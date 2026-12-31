import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateIf, ValidateNested } from 'class-validator';
import type { Connection } from 'mongoose';
import { resolveActor, type CastCache } from './actor-votes';
import { ReviewFeelingsDto } from './review-feelings';

class CharacterChoice {
  @ApiProperty({ type: String, maxLength: 100, pattern: '\\S' })
  @IsString() @Matches(/\S/) @MaxLength(100) favoriteCharacter!: string;
  @ApiPropertyOptional({ type: String, maxLength: 500 })
  @IsOptional() @IsString() @MaxLength(500) favoriteCastId?: string;
}

export class ReviewChoicesDto extends ReviewFeelingsDto {
  @ApiPropertyOptional({ type: String, maxLength: 100, description: 'Voto único legado. Na resposta, representa o primeiro favorito.' })
  @IsOptional() @IsString() @MaxLength(100) favoriteCharacter?: string;
  @ApiPropertyOptional({ type: String, maxLength: 500, description: 'Referência do primeiro personagem no elenco.' })
  @IsOptional() @IsString() @MaxLength(500) favoriteCastId?: string;
  @ApiPropertyOptional({
    type: [CharacterChoice],
    description: 'Lista de favoritos, com prioridade sobre o voto único. Cada referência deve corresponder ao personagem no elenco. Votos repetidos são consolidados. Na avaliação individual, [] limpa e omitir todos os campos de voto mantém as escolhas.',
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray() @IsObject({ each: true }) @ValidateNested({ each: true }) @Type(() => CharacterChoice)
  favoriteCharacters?: CharacterChoice[];
}

const emptyIdentity = { favoriteCastId: '', favoriteActorId: '', favoriteActorName: '', favoriteActorPhoto: '' };
export const emptyVoteIdentity = { ...emptyIdentity, favoriteCharacter: '', favoriteCharacters: [] };
export const voteSchema = { _id: false, favoriteCharacter: String, favoriteCastId: String, favoriteActorId: String, favoriteActorName: String, favoriteActorPhoto: String };
export type SavedVote = CharacterChoice & Partial<typeof emptyIdentity>;
type Review = Partial<SavedVote> & { favoriteCharacters?: SavedVote[] };

// O campo singular espelha o primeiro voto e nunca deve ser contado novamente.
export function savedVotes(review?: Review): SavedVote[] {
  if (review?.favoriteCharacters) return review.favoriteCharacters;
  if (!review?.favoriteCharacter?.trim()) return [];
  const { favoriteCharacter, favoriteCastId, favoriteActorId, favoriteActorName, favoriteActorPhoto } = review;
  return [{ favoriteCharacter, favoriteCastId, favoriteActorId, favoriteActorName, favoriteActorPhoto }];
}

export function publicVotes(review?: Review) {
  return savedVotes(review).map(({ favoriteCharacter, favoriteCastId }) => ({ favoriteCharacter, favoriteCastId: favoriteCastId || '' }));
}

export async function voteFields(connection: Connection, catalogId: string | undefined, dto: ReviewChoicesDto, previous?: Review, season?: number, episode?: number) {
  const old = savedVotes(previous);
  const choices = dto.favoriteCharacters ?? (dto.favoriteCharacter == null ? old : savedVotes(dto));
  if (!choices.length) return emptyVoteIdentity;
  const favorites = new Map<string, SavedVote>();
  let caches: CastCache[] | undefined;
  for (const choice of choices) {
    const name = choice.favoriteCharacter.trim();
    const castId = choice.favoriteCastId;
    const prior = old.find(vote => vote.favoriteCharacter === name && (!castId || vote.favoriteCastId === castId));
    let identity = emptyIdentity;
    if (prior?.favoriteActorId) {
      // Uma edição continua válida mesmo depois de expirar o cache do elenco.
      identity = { favoriteCastId: prior.favoriteCastId || '', favoriteActorId: prior.favoriteActorId, favoriteActorName: prior.favoriteActorName || '', favoriteActorPhoto: prior.favoriteActorPhoto || '' };
    } else if (catalogId && /^tmdb:(movie|series):[0-9]+$/.test(catalogId)) {
      // Carrega o elenco uma única vez e aceita dados do ator apenas do catálogo.
      caches ??= await connection.collection<CastCache>('catalog_cast').find({ _id: { $regex: '^' + catalogId + ':' } }).toArray();
      const actor = resolveActor({ catalogId, name, kind: '', favoriteCastId: castId, season, episode }, caches);
      if (castId && !actor) throw new BadRequestException('Personagem não encontrado no elenco. Atualize o elenco e tente novamente.');
      if (actor) identity = { favoriteCastId: actor.castId, favoriteActorId: actor.id, favoriteActorName: actor.name, favoriteActorPhoto: actor.photo };
    } else if (castId) throw new BadRequestException('Personagem inválido para este título.');
    const key = identity.favoriteCastId || name.toLowerCase().replace(/\s+/g, ' ');
    if (!favorites.has(key)) favorites.set(key, { favoriteCharacter: name, ...identity });
  }
  const favoriteCharacters = [...favorites.values()];
  return { ...favoriteCharacters[0], favoriteCharacters };
}
