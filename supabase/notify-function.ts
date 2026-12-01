// @ts-nocheck
// ════════════════════════════════════════════════════════════════
//  Saugerteam – Edge Function "notify"
//  Verschickt die Push-Benachrichtigungen.
//  In Supabase: Edge Functions → Deploy a new function → Via Editor,
//  Name: notify  →  diesen kompletten Inhalt einfügen → Deploy.
// ════════════════════════════════════════════════════════════════
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k) => (Deno.env.get(k) || "").trim();
function serviceKey() {
  if (env("SERVICE_KEY")) return env("SERVICE_KEY");
  if (env("SUPABASE_SERVICE_ROLE_KEY")) return env("SUPABASE_SERVICE_ROLE_KEY");
  if (env("SUPABASE_SECRET_KEY")) return env("SUPABASE_SECRET_KEY");
  try { const j = JSON.parse(env("SUPABASE_SECRET_KEYS")); return j.default || Object.values(j)[0]; } catch { return ""; }
}

const APP_URL = env("APP_URL") || "/";
const WEEKDAY_WINDOW = env("WEEKDAY_WINDOW") || "9–15 Uhr";
const WEEKEND_WINDOW = env("WEEKEND_WINDOW") || "8–10 Uhr";
const MONTHS = ["Januar","Februar","März","April","Mai","Juni","Juli","August","September","Oktober","November","Dezember"];
const DOW = ["So","Mo","Di","Mi","Do","Fr","Sa"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const parse = (s) => { const [y, m, d] = s.split("-").map(Number); return { y, m, d }; };
const dowOf = (s) => { const { y, m, d } = parse(s); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const fmtDay = (s) => { const { m, d } = parse(s); return `${DOW[dowOf(s)]}, ${d}. ${MONTHS[m - 1].slice(0, 3)}${m === 5 ? "" : "."}`; };
const windowFor = (s) => [0, 6].includes(dowOf(s)) ? WEEKEND_WINDOW : WEEKDAY_WINDOW;
const monthName = (k) => MONTHS[Number(k.split("-")[1]) - 1];
// Datum in deutscher Zeit, offset in Tagen (1 = morgen)
const berlinDate = (offset = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date(Date.now() + offset * 86400000));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const KEY = serviceKey();
    if (!KEY) return reply({ error: "Kein Service-Key gefunden – Secret SERVICE_KEY anlegen (siehe Anleitung)." }, 500);
    if (!env("VAPID_PUBLIC_KEY") || !env("VAPID_PRIVATE_KEY")) return reply({ error: "VAPID-Schlüssel fehlen in den Secrets." }, 500);
    webpush.setVapidDetails(env("VAPID_SUBJECT") || "mailto:saugerteam@example.com", env("VAPID_PUBLIC_KEY"), env("VAPID_PRIVATE_KEY"));
    const db = createClient(env("SUPABASE_URL"), KEY, { auth: { persistSession: false } });

    const body = await req.json().catch(() => ({}));
    const type = body.type;

    const checkPin = async () => {
      const { data, error } = await db.rpc("admin_check", { p_pin: String(body.pin || "") });
      if (error) throw new Error(error.message);
      if (!data) throw Object.assign(new Error("Falsche PIN"), { status: 403 });
    };
    const subsWhere = async (column) => {
      const { data, error } = await db.from("push_subscriptions").select("*").eq(column, true);
      if (error) throw new Error(error.message);
      return data || [];
    };
    let sent = 0, failed = 0;
    const send = async (sub, payload) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload), { TTL: 60 * 60 * 24, urgency: "normal" });
        sent++;
      } catch (e) {
        failed++;
        // Gerät abgemeldet / App gelöscht → Eintrag entfernen
        if (e && (e.statusCode === 404 || e.statusCode === 410)) await db.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
        else console.error("Push-Fehler", e && (e.statusCode || e.message), e && e.body);
      }
    };
    const getPlan = async (month) => {
      const { data, error } = await db.from("months").select("plan").eq("month", month).maybeSingle();
      if (error) throw new Error(error.message);
      return (data && data.plan && data.plan.sessions) || null;
    };

    // ── Test an ein einzelnes Gerät ───────────────────────────────
    if (type === "test") {
      const { data } = await db.from("push_subscriptions").select("*").eq("endpoint", String(body.endpoint || "")).maybeSingle();
      if (!data) return reply({ error: "Gerät nicht registriert" }, 404);
      await send(data, { title: "Saugerteam", body: `Test erfolgreich – hallo ${data.member}! 👋`, url: APP_URL + "#einstellungen", tag: "test" });
      return reply({ sent, failed });
    }

    // ── Neue Termine freigegeben ──────────────────────────────────
    if (type === "new_dates") {
      await checkPin();
      const month = String(body.month || "");
      if (!/^\d{4}-\d{2}$/.test(month)) return reply({ error: "Monat fehlt" }, 400);
      for (const s of await subsWhere("new_dates"))
        await send(s, { title: "Neue Termine 🗓️", body: `Neue Termine für ${monthName(month)} – trag deine Tage ein`, url: APP_URL + "#termine", tag: "new-" + month });
      return reply({ sent, failed });
    }

    // ── Plan festgelegt: jede eingeteilte Person bekommt ihre Termine ──
    if (type === "assigned") {
      await checkPin();
      const month = String(body.month || "");
      const plan = await getPlan(month);
      if (!plan) return reply({ error: "Für diesen Monat ist kein Plan festgelegt" }, 400);
      const per = {};
      const act = (s) => s.people.filter((x) => !(s.cancelled || []).includes(x));
      for (const s of plan) for (const p of act(s)) {
        const partner = act(s).filter((x) => x !== p).join(" & ") || "allein";
        (per[p] = per[p] || []).push(`${fmtDay(s.day)} mit ${partner}`);
      }
      for (const s of await subsWhere("assigned")) {
        const list = per[s.member];
        if (!list) continue;
        await send(s, { title: "Du bist eingeteilt ✅", body: `Du bist eingeteilt: ${list.join(" · ")}`, url: APP_URL + "#termine", tag: "assigned-" + month });
      }
      return reply({ sent, failed });
    }

    // ── Erinnerung am Vorabend (wird täglich vom Cron-Job aufgerufen) ──
    if (type === "reminder") {
      if (!env("CRON_SECRET") || body.secret !== env("CRON_SECRET")) return reply({ error: "Nicht erlaubt" }, 403);
      const tomorrow = berlinDate(1);
      const plan = await getPlan(tomorrow.slice(0, 7));
      const sessions = (plan || []).filter((s) => s.day === tomorrow);
      if (!sessions.length) return reply({ sent: 0, info: "Morgen kein Termin" });
      const subs = await subsWhere("reminder");
      for (const s of sessions) for (const p of s.people.filter((x) => !(s.cancelled || []).includes(x))) {
        // nur einmal pro Person und Tag
        const { error } = await db.from("push_log").insert({ kind: "reminder", ref: `${tomorrow}|${p}` });
        if (error) continue;
        const partner = s.people.filter((x) => x !== p && !(s.cancelled || []).includes(x)).join(" & ");
        for (const sub of subs.filter((x) => x.member === p))
          await send(sub, { title: "Morgen ist Saugen dran 🧗", body: `Morgen, ${fmtDay(tomorrow)} · ${windowFor(tomorrow)}${partner ? ` mit ${partner}` : ""}`, url: APP_URL + "#einsatz", tag: "rem-" + tomorrow });
      }
      return reply({ sent, failed });
    }

    return reply({ error: "Unbekannter Typ" }, 400);
  } catch (e) {
    return reply({ error: e.message || String(e) }, e.status || 500);
  }
});
