import { IsIn } from "class-validator";

export class PlanCheckoutDto {
  @IsIn(["premium", "vip", "business"])
  tier!: "premium" | "vip" | "business";
}
