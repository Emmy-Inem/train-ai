import { supabase } from "./supabaseClient.js";
// Unavailable data never enables illustrative workspace records.
export const HAS_DATABASE = Boolean(supabase);
export const DEMO_MODE = false;
export function liveOr(live) { return live; }
