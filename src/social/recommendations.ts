import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Post,
  Req,
} from "@nestjs/common";
import { InjectConnection } from "@nestjs/mongoose";
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from "@nestjs/swagger";
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  Matches,
  Max,
  Min,
  ValidateIf,
} from "class-validator";
import { Connection, Types } from "mongoose";
import type { Request } from "express";
import { AuthService } from "../auth/auth.service";
import { CatalogService, CatalogTitle, parseStreamingFilter } from "../catalog/catalog.module";
import { getConfig } from "../config";
import { canViewProfile, SocialSettings, visibilityOf } from "./social-store";

const optional = () => ValidateIf((_o, v) => v !== undefined);
export class PickDto {
  @ApiProperty({ enum: ["movie", "series", "game"] })
  @IsIn(["movie", "series", "game"])
  kind!: string;

  @ApiProperty({
    type: [String],
    maxItems: 5,
    uniqueItems: true,
    description:
      "IDs de amigos (24 caracteres hexadecimais minúsculos). Vazio para escolha individual.",
  })
  @IsArray()
  @ArrayMaxSize(5)
  @ArrayUnique()
  @Matches(/^[a-f0-9]{24}$/, { each: true })
  friends!: string[];

  @ApiProperty({
    description:
      "Remove conclusões registradas pelos participantes. Para amigos só considera conclusões visíveis.",
  })
  @IsBoolean()
  unseen!: boolean;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 999999999,
    description: "ID do gênero na categoria selecionada.",
  })
  @optional()
  @IsInt()
  @Min(1)
  @Max(999999999)
  genre?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 999999999, description: "ID IGDB, só para jogos." })
  @optional()
  @IsInt()
  @Min(1)
  @Max(999999999)
  platform?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 999999999,
    description: "Serviço por assinatura no Brasil, só para filmes e séries.",
  })
  @optional()
  @IsInt()
  @Min(1)
  @Max(999999999)
  provider?: number;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 600,
    description: "Duração máxima em minutos, só para filmes.",
  })
  @optional()
  @IsInt()
  @Min(1)
  @Max(600)
  maxMinutes?: number;
}

const normalize = (name: string) =>
  name
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
type Signal = {
  _id: Types.ObjectId;
  ownerId: Types.ObjectId;
  title: string;
  catalogId?: string;
  status: string;
  stars?: number;
  genres?: string[];
  archived?: boolean;
};

export function taste(rows: Signal[], favorites: Set<string>) {
  const seen = new Set<string>(),
    weights = new Map<string, number>();
  const distinct = new Set<string>();
  for (const row of rows) {
    const key = row.catalogId || normalize(row.title);
    if (row.status === "completed") seen.add(key);
    if (row.archived || distinct.has(key)) continue;
    const favorite = favorites.has(String(row._id));
    if (!favorite && row.status !== "completed") continue;
    distinct.add(key);
    // Uma nota baixa reduz a afinidade. Sem nota, concluir já é um sinal leve.
    const score =
      (favorite ? 4 : 0) + (row.stars ? (row.stars - 3) * 2 : row.status === "completed" ? 1 : 0);
    for (const genre of new Set((row.genres || []).map(normalize))) {
      weights.set(genre, (weights.get(genre) || 0) + score);
    }
  }
  // Normalização individual evita que o maior histórico domine uma escolha em grupo.
  let scale = 1;
  for (const weight of weights.values()) scale = Math.max(scale, Math.abs(weight));
  return { seen, affinity: (genre: string) => (weights.get(normalize(genre)) || 0) / scale };
}

export function rankPicks(
  titles: CatalogTitle[],
  tastes: ReturnType<typeof taste>[],
  unseen: boolean,
) {
  const today = new Date().toISOString().slice(0, 10);
  return titles
    .filter(
      (title) =>
        !title.unreleased &&
        (!title.releaseDate || title.releaseDate <= today) &&
        (!unseen ||
          !tastes.some((p) => p.seen.has(title.catalogId) || p.seen.has(normalize(title.title)))),
    )
    .map((title) => {
      const genres = title.genres || [];
      const scores = tastes.map(
        (p) => genres.reduce((sum, g) => sum + p.affinity(g), 0) / Math.max(1, genres.length),
      );
      // Favorece consenso e mantém a ordem do catálogo em caso de empate ou histórico vazio.
      const score =
        (0.75 * scores.reduce((sum, x) => sum + x, 0)) / tastes.length + 0.25 * Math.min(...scores);
      const matches = genres.filter((g) => tastes.reduce((sum, p) => sum + p.affinity(g), 0) > 0);
      return { title, score, matches: score > 0 ? matches : [] };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ title, matches }) => ({ title, matches }));
}

@Injectable()
export class PickService {
  constructor(
    @InjectConnection() private readonly db: Connection,
    private readonly catalog: CatalogService,
  ) {}

  async friends(viewer: string) {
    const links = await this.db
      .collection("friendships")
      .find({ status: "accepted", $or: [{ sender: viewer }, { receiver: viewer }] })
      .toArray();
    const ids = links.map(
      (row) => new Types.ObjectId(row.sender === viewer ? row.receiver : row.sender),
    );
    const profiles = await this.db
      .collection<SocialSettings>("social_profiles")
      .find(
        { _id: { $in: [new Types.ObjectId(viewer), ...ids] }, shareComparison: true },
        { projection: { profileVisibility: 1, publicProfile: 1 } },
      )
      .toArray();
    const visible = profiles.filter((p) => canViewProfile(visibilityOf(p), true));
    if (!visible.some((p) => String(p._id) === viewer)) return [];
    const users = await this.db
      .collection("users")
      .find(
        { _id: { $in: visible.filter((p) => String(p._id) !== viewer).map((p) => p._id) } },
        { projection: { displayName: 1 } },
      )
      .sort({ displayName: 1 })
      .toArray();
    return users.map((user) => ({ id: String(user._id), name: user.displayName || "Player" }));
  }

  async choose(viewer: string, language: string, dto: PickDto) {
    if (
      (dto.maxMinutes && dto.kind !== "movie") ||
      (dto.platform && dto.kind !== "game") ||
      (dto.provider && dto.kind === "game")
    )
      throw new BadRequestException("Filtros incompatíveis com a categoria.");
    const checkAccess = async () => {
      if (!dto.friends.length) return;
      const allowed = new Set((await this.friends(viewer)).map((friend) => friend.id));
      if (dto.friends.some((id) => !allowed.has(id)))
        throw new ForbiddenException(
          "Confira a amizade, a visibilidade e a permissão de comparação de todos.",
        );
    };
    await checkAccess();
    this.catalog.limit(viewer);
    const streaming = dto.provider
      ? parseStreamingFilter(dto.kind, String(dto.provider), "BR", undefined)
      : undefined;
    const { results } = await this.catalog.browse(
      dto.kind,
      language,
      1,
      dto.genre?.toString(),
      "",
      "",
      dto.platform,
      undefined,
      undefined,
      streaming,
      {},
      undefined,
      {},
      dto.maxMinutes,
    );
    // Revalidar após a chamada externa: amizade ou permissão pode ter mudado durante a busca.
    await checkAccess();
    const tastes = await Promise.all(
      [viewer, ...dto.friends].map(async (id) => {
        const ownerId = new Types.ObjectId(id);
        const profile = await this.db
          .collection<SocialSettings>("social_profiles")
          .findOne({ _id: ownerId }, { projection: { favoriteIds: 1 } });
        const favorites = profile?.favoriteIds || [];
        const rows = await this.db
          .collection<Signal>("library_items")
          .find(
            {
              ownerId,
              kind: dto.kind,
              ...(viewer === id ? {} : { archived: { $ne: true } }),
              $or: [
                { status: "completed" },
                { _id: { $in: favorites.map((key) => new Types.ObjectId(key)) } },
              ],
            },
            { projection: { title: 1, catalogId: 1, status: 1, genres: 1, stars: 1, archived: 1 } },
          )
          .sort({ updatedAt: -1, _id: -1 })
          .toArray();
        return taste(rows, new Set(favorites));
      }),
    );
    return { results: rankPicks(results, tastes, dto.unseen) };
  }
}

@ApiTags("social")
@ApiCookieAuth("session")
@Controller("social")
export class PickController {
  constructor(
    private readonly picks: PickService,
    private readonly auth: AuthService,
  ) {}

  @Get("recommendations/friends")
  @ApiOperation({
    summary: "Amigos disponíveis para escolher juntos",
    description: "Exige amizade aceita, visibilidade mútua e permissão de comparação de ambos.",
  })
  @ApiOkResponse({ description: "Lista de amigos elegíveis com id e name." })
  async friends(@Req() request: Request) {
    return this.picks.friends((await this.auth.forRequest(request)).id);
  }

  @Post("recommendations")
  @HttpCode(200)
  @ApiOperation({
    summary: "Recomendações individuais ou em grupo",
    description:
      "Somente leitura. Amigos precisam de visibilidade mútua e comparação ativa. Ordena a primeira página filtrada por afinidade de gêneros com conclusões, notas e favoritos da categoria. Sem sinais usa a ordem do catálogo.",
  })
  @ApiOkResponse({
    description:
      "results contém até 8 objetos com title (obra do catálogo) e matches (gêneros de afinidade agregada), sem dados individuais.",
  })
  async choose(@Req() request: Request, @Body() dto: PickDto) {
    if (request.headers.origin !== getConfig().origin)
      throw new ForbiddenException("Origem não permitida.");
    const user = await this.auth.forRequest(request);
    return this.picks.choose(user.id, user.language, dto);
  }
}
