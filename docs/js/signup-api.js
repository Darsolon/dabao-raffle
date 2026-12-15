// The signup mailbox (supabase/schema.sql). Only used before the draw: drawing and verifying never need it.
import { SUPABASE_KEY, SUPABASE_URL } from "./config.js";

const TIMEOUT_MS = 8000;

export const signupAvailable = () => !!(SUPABASE_URL && SUPABASE_KEY);

async function rpc(name, args) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: SUPABASE_KEY, "content-type": "application/json" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`the signup server answered ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

export const openSignup = (key) => rpc("open_signup", { host_key: key });
export const listSignups = (key) => rpc("list_signups", { host_key: key });
export const closeSignup = (key) => rpc("close_signup", { host_key: key });
export const deleteSignup = (key) => rpc("delete_signup", { host_key: key });
/** "ok", "taken", "closed" or "full" */
export const signUp = (room, ticket, name) => rpc("sign_up", { room_id: room, ticket_id: ticket, display_name: name });
