import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsOptional, ValidateIf } from 'class-validator';

const options = ['loved', 'liked', 'neutral', 'disliked', 'scared', 'happy', 'amused', 'sad', 'surprised', 'excited', 'moved', 'bored'];

export class ReviewFeelingsDto {
  @ApiPropertyOptional({ type: String, enum: ['', ...options], description: 'Campo legado. Recebe uma emoção ou texto vazio para limpar. Na leitura, representa a primeira seleção.' })
  @IsOptional() @IsIn(['', ...options]) feeling?: string;

  @ApiPropertyOptional({
    enum: options, isArray: true, uniqueItems: true, maxItems: options.length,
    description: 'Emoções da avaliação, sem repetição. Substitui feeling quando ambos são enviados. Use [] para limpar. Omitir os dois campos preserva as escolhas ao editar a avaliação.',
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray() @ArrayMaxSize(options.length) @ArrayUnique() @IsIn(options, { each: true })
  feelings?: string[];
}

// Registros antigos não têm lista. Uma lista vazia explícita representa a remoção de todos os votos.
export function reviewFeelings(review?: ReviewFeelingsDto) {
  return review?.feelings ?? (review?.feeling ? [review.feeling] : []);
}

export function feelingFields(review: ReviewFeelingsDto, previous?: ReviewFeelingsDto) {
  const feelings = reviewFeelings(review.feelings === undefined && review.feeling == null ? previous : review);
  // Clientes antigos e o cálculo de XP ainda consultam a primeira emoção.
  return { feelings, feeling: feelings[0] || '' };
}
