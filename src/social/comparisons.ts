import {
  BadRequestException,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import {
  ApiCookieAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { InjectConnection } from "@nestjs/mongoose";
import { Connection, Types } from "mongoose";
import type { Request } from "express";
import { AuthService } from "../auth/auth.service";
import { getConfig } from "../config";
import { saveNotification } from "../notifications/notification-store";
import { SocialSettings, visibilityOf } from "./social-store";

const reasons = [
  "available",
  "individual",
  "private",
  "disabled",
  "my-settings",
  "sent",
  "received",
  "declined",
  "revoked",
  "cancelled",
  "cooldown",
] as const;
type Reason = (typeof reasons)[number];
const actions = ["request", "accept", "decline", "cancel", "revoke"];
const day = 86400000;
class ComparisonFriend {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() eligible!: boolean;
  @ApiProperty({
    enum: reasons,
    description:
      "available usa preferências gerais, individual é uma exceção aceita. sent e received indicam pedidos em aberto. cooldown impede reenvio por 24 horas.",
  })
  reason!: Reason;
  @ApiProperty({
    type: String,
    nullable: true,
    description: "Identificador do pedido pendente ou da autorização individual ativa.",
  })
  requestId!: string | null;
}

// A exceção pertence ao documento da amizade. Remover e adicionar o mesmo amigo
// cria outro documento, sem restaurar consentimentos nem pedidos antigos.
export async function comparisonFriends(db: Connection, viewer: string, target?: string) {
  const links = await db
    .collection("friendships")
    .find({
      status: "accepted",
      $or: target
        ? [
            { sender: viewer, receiver: target },
            { sender: target, receiver: viewer },
          ]
        : [{ sender: viewer }, { receiver: viewer }],
    })
    .toArray();
  const byId = new Map(
    links.map((row) => [String(row.sender === viewer ? row.receiver : row.sender), row]),
  );
  const ids = [...byId.keys()].map((id) => new Types.ObjectId(id));
  const [profiles, users] = await Promise.all([
    db
      .collection<SocialSettings>("social_profiles")
      .find(
        { _id: { $in: [new Types.ObjectId(viewer), ...ids] } },
        { projection: { profileVisibility: 1, publicProfile: 1, shareComparison: 1 } },
      )
      .toArray(),
    db
      .collection("users")
      .find({ _id: { $in: ids } }, { projection: { displayName: 1 } })
      .sort({ displayName: 1 })
      .toArray(),
  ]);
  const settings = new Map(profiles.map((p) => [String(p._id), p]));
  const mine = settings.get(viewer);
  return users.map((user) => {
    const id = String(user._id),
      link = byId.get(id)!,
      other = settings.get(id),
      grant = link.comparison;
    const hidden = visibilityOf(other) === "private";
    let reason: Reason;
    if (grant?.state === "accepted") reason = "individual";
    else if (grant?.state === "pending") reason = grant.from === viewer ? "sent" : "received";
    else if (grant?.blocked === viewer && grant.until > new Date()) reason = "cooldown";
    else if (grant?.state === "cancelled") reason = "cancelled";
    else if (grant?.state === "revoked") reason = "revoked";
    else if (grant?.state === "declined") reason = "declined";
    else if (hidden) reason = "private";
    else if (!other?.shareComparison) reason = "disabled";
    else if (visibilityOf(mine) === "private" || !mine?.shareComparison) reason = "my-settings";
    else reason = "available";
    const friend: ComparisonFriend = {
      id,
      name: user.displayName || "Player",
      reason,
      eligible: reason === "available" || reason === "individual",
      requestId: ["individual", "sent", "received"].includes(reason) ? grant.id : null,
    };
    return { friend, hidden, link };
  });
}

@ApiTags("social")
@ApiCookieAuth("session")
@Controller("social/comparisons")
export class ComparisonController {
  constructor(
    @InjectConnection() private readonly db: Connection,
    private readonly auth: AuthService,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      "Listar todas as amizades confirmadas e a disponibilidade para comparar e escolher juntos",
  })
  @ApiOkResponse({ type: [ComparisonFriend] })
  async list(@Req() req: Request) {
    return (await comparisonFriends(this.db, (await this.auth.forRequest(req)).id)).map(
      (row) => row.friend,
    );
  }

  @Post(":id/:action")
  @HttpCode(204)
  @ApiParam({
    name: "id",
    description:
      "ID do amigo para request. Nas demais ações, ID do pedido. 24 caracteres hexadecimais minúsculos.",
  })
  @ApiParam({ name: "action", enum: actions })
  @ApiOperation({
    summary: "Gerenciar permissão de comparação entre dois amigos",
    description:
      "Solicitar e aceitar autoriza nos dois sentidos a comparação agregada e sugestões em grupo, sem abrir o perfil. Só o destinatário aceita ou recusa. Só o remetente cancela. Qualquer participante revoga a exceção. Após recusa ou revogação a outra parte aguarda 24h antes de pedir novamente. Cancelar encerra a solicitação e aplica o mesmo intervalo ao remetente. Uma permissão individual encerrada exige novo aceite.",
  })
  @ApiNoContentResponse({ description: "Operação concluída." })
  @ApiResponse({ status: 400, description: "ID ou ação inválida." })
  @ApiResponse({ status: 403, description: "Origem inválida." })
  @ApiResponse({ status: 404, description: "Amizade ou pedido indisponível para esta ação." })
  @ApiResponse({
    status: 409,
    description: "Comparação disponível, pedido em andamento ou reenvio bloqueado.",
  })
  async change(@Req() req: Request, @Param("id") id: string, @Param("action") action: string) {
    if (req.headers.origin !== getConfig().origin) throw new ForbiddenException();
    const viewer = (await this.auth.forRequest(req)).id;
    if (!/^[a-f0-9]{24}$/.test(id) || !actions.includes(action)) throw new BadRequestException();
    const links = this.db.collection("friendships");
    if (action === "request") {
      const pair = (await comparisonFriends(this.db, viewer, id))[0];
      if (!pair || viewer === id) throw new NotFoundException();
      const { friend, link } = pair;
      if (friend.eligible || ["received", "cooldown"].includes(friend.reason))
        throw new ConflictException();
      // Repetir uma solicitação recupera a mesma notificação se a gravação anterior falhou.
      const grant =
        friend.reason === "sent"
          ? link.comparison
          : {
              id: new Types.ObjectId().toString(),
              state: "pending",
              from: viewer,
              to: id,
              createdAt: new Date(),
            };
      if (friend.reason !== "sent") {
        const result = await links.updateOne(
          { _id: link._id, status: "accepted", comparison: link.comparison ?? { $exists: false } },
          { $set: { comparison: grant } },
        );
        if (!result.matchedCount) throw new ConflictException();
      }
      await saveNotification(this.db, {
        kind: "comparison-request",
        ownerId: new Types.ObjectId(id),
        senderId: viewer,
        sourceId: grant.id,
        createdAt: grant.createdAt,
      });
      return;
    }
    // O ID muda a cada pedido. Uma notificação antiga nunca aprova um pedido novo.
    const filter = {
      status: "accepted",
      "comparison.id": id,
      $or: [{ sender: viewer }, { receiver: viewer }],
      "comparison.state": action === "revoke" ? "accepted" : "pending",
      ...(action === "revoke"
        ? {}
        : action === "cancel"
          ? { "comparison.from": viewer }
          : { "comparison.to": viewer }),
    };
    const link = await links.findOne(filter);
    if (!link) throw new NotFoundException();
    const other = link.sender === viewer ? link.receiver : link.sender;
    const next =
      action === "accept"
        ? { ...link.comparison, state: "accepted" }
        : {
            id,
            state:
              action === "decline" ? "declined" : action === "cancel" ? "cancelled" : "revoked",
            blocked: action === "cancel" ? viewer : other,
            until: new Date(Date.now() + day),
          };
    const result = await links.updateOne(
      { ...filter, _id: link._id },
      { $set: { comparison: next } },
    );
    if (!result.matchedCount) throw new NotFoundException();
    await this.db.collection("user_notifications").updateOne(
      {
        ownerId: new Types.ObjectId(link.comparison.to),
        kind: "comparison-request",
        sourceId: id,
        readAt: { $exists: false },
      },
      { $set: { readAt: new Date() } },
    );
  }
}
