// Onde a sessão do WhatsApp fica salva: "file" (disco/volume da Railway, padrão) ou "supabase".
const fs = require("fs");
const { useMultiFileAuthState } = require("@whiskeysockets/baileys");
const { useSupabaseAuthState, clearSupabaseAuthState } = require("./supabaseAuthState");

const STORAGE = (process.env.AUTH_STORAGE || "file").toLowerCase();
const AUTH_DIR = process.env.AUTH_DIR || "./auth_info";

async function useAuthState() {
  if (STORAGE === "supabase") return useSupabaseAuthState();
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  return useMultiFileAuthState(AUTH_DIR);
}

async function clearAuthState() {
  if (STORAGE === "supabase") return clearSupabaseAuthState();
  // Apaga só o conteúdo: AUTH_DIR pode ser a raiz de um volume (não pode ser removida).
  if (!fs.existsSync(AUTH_DIR)) return;
  for (const name of fs.readdirSync(AUTH_DIR)) {
    fs.rmSync(`${AUTH_DIR}/${name}`, { recursive: true, force: true });
  }
}

console.log(`[baileys] auth storage: ${STORAGE}${STORAGE === "file" ? ` (${AUTH_DIR})` : ""}`);
module.exports = { useAuthState, clearAuthState };
