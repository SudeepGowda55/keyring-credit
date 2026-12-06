// Types of pricing.mjs (mirror of the lender agent's pricing in src/agents/lender.ts and src/math.ts)
export type Terms = { ltv: number; liqLtv: number; aprPct: number; termDays: number };
export type Market = { source: string; spot: number; change7dPct: number; change30dPct: number; vol30d: number; dailyCloses: number[] };
export type Request = { usdc: number; collateralTinybar: number; note: string; requires?: { minUsdc: number; termDays: number } };
export type Proposal = { decision: "lend"; terms: Terms; clamped: string[]; reasoning: string } | { decision: "decline"; reasoning: string };
export const BOUNDS: { ltv: [number, number]; liqLtv: [number, number]; aprPct: [number, number]; termDays: [number, number] };
export const SYSTEM: string;
export function boundTerms(p: Record<string, unknown>): { terms: Terms; clamped: string[] };
export function fixedRules(): Terms;
export function principalFor(requestedUsdc: number, tinybar: number, price: number, ltv: number): number;
export function interestFor(principal: number, aprPct: number, termDays: number): number;
export function realizedVol(closes: number[]): number;
export function readProposal(json: Record<string, unknown>): Proposal;
export function pricingInput(m: Market, req: Request): string;
