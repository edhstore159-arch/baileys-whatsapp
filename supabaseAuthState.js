const { createClient } = require("@supabase/supabase-js");
const {
  BufferJSON,
  initAuthCreds,
  proto,
} = require("@whiskeysockets/baileys");

const TABLE = "wa_auth_state";
const CREDS_ID = "creds";
let supabaseClient;

function getSupabase() {
  if (supabaseClient) return supabaseClient;

  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for WhatsApp auth persistence");
  }

  supabaseClient = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return supabaseClient;
}

function serialize(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

function deserialize(value) {
  return JSON.parse(value, BufferJSON.reviver);
}

async function useSupabaseAuthState() {
  const supabase = getSupabase();
  const { data: credsRow, error: credsError } = await supabase
    .from(TABLE)
    .select("value")
    .eq("id", CREDS_ID)
    .maybeSingle();

  if (credsError) throw new Error(`Failed to load WhatsApp credentials: ${credsError.message}`);

  const creds = credsRow?.value ? deserialize(credsRow.value) : initAuthCreds();

  const state = {
    creds,
    keys: {
      async get(type, ids) {
        if (!ids.length) return {};
        const rowIds = ids.map((id) => `${type}-${id}`);
        const { data, error } = await supabase
          .from(TABLE)
          .select("id,value")
          .in("id", rowIds);
        if (error) throw new Error(`Failed to load WhatsApp key data: ${error.message}`);

        const result = {};
        for (const row of data || []) {
          const keyId = row.id.slice(type.length + 1);
          const value = deserialize(row.value);
          result[keyId] = type === "app-state-sync-key"
            ? proto.Message.AppStateSyncKeyData.fromObject(value)
            : value;
        }
        return result;
      },

      async set(data) {
        const upserts = [];
        const removals = [];

        for (const [type, values] of Object.entries(data)) {
          for (const [id, value] of Object.entries(values || {})) {
            const rowId = `${type}-${id}`;
            if (value == null) {
              removals.push(rowId);
            } else {
              upserts.push({ id: rowId, value: serialize(value), updated_at: new Date().toISOString() });
            }
          }
        }

        if (upserts.length) {
          const { error } = await supabase.from(TABLE).upsert(upserts, { onConflict: "id" });
          if (error) throw new Error(`Failed to save WhatsApp key data: ${error.message}`);
        }
        if (removals.length) {
          const { error } = await supabase.from(TABLE).delete().in("id", removals);
          if (error) throw new Error(`Failed to delete WhatsApp key data: ${error.message}`);
        }
      },
    },
  };

  const saveCreds = async () => {
    const { error } = await supabase.from(TABLE).upsert({
      id: CREDS_ID,
      value: serialize(creds),
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" });
    if (error) throw new Error(`Failed to save WhatsApp credentials: ${error.message}`);
  };

  return { state, saveCreds };
}

async function clearSupabaseAuthState() {
  const { error } = await getSupabase().from(TABLE).delete().neq("id", "");
  if (error) throw new Error(`Failed to clear WhatsApp auth state: ${error.message}`);
}

module.exports = { useSupabaseAuthState, clearSupabaseAuthState };
