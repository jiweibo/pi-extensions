export type RecommendationStrategy = "normalize" | "ngram" | "weighted" | "hybrid";
export type RecommendationMatch = { path: string; points: number };
export type RecommendationResult = { matches: RecommendationMatch[]; partial: boolean };
export declare function recommend(
  root: string,
  title: string,
  body: string,
  strategy?: RecommendationStrategy,
): Promise<RecommendationResult>;
