import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import { MAX_RECIPE_LINES } from '../recipes.types.js';

/*
 * PUT /menu-items/:id/recipe body. Unknown fields at any level are rejected by the global ValidationPipe
 * (whitelist + forbidNonWhitelisted; nested objects are validated through ValidateNested + Type). Quantities are
 * decimal STRINGS (JSON numbers are rejected); the service validates them exactly against the ingredient's unit.
 */
export class RecipeLineDto {
  @IsUUID('all')
  ingredientId!: string;

  @IsString()
  @MaxLength(20)
  quantityPerDish!: string;
}

export class ReplaceRecipeDto {
  @IsArray()
  @ArrayMaxSize(MAX_RECIPE_LINES, { message: `lines must contain at most ${String(MAX_RECIPE_LINES)} ingredients` })
  @ValidateNested({ each: true })
  @Type(() => RecipeLineDto)
  lines!: RecipeLineDto[];
}
