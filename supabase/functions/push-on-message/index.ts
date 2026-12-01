import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY")!;
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY")!;
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") || "mailto:admin@example.com";

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

Deno.serve(async (req) => {
  try {
    const payload = await req.json();
    const record = payload.record || payload;
    if (!record?.chat_id || !record?.sender_id) {
      return new Response(JSON.stringify({ ok: true, skipped: true }), { headers: { "Content-Type": "application/json" } });
    }

    const { data: members } = await supabase
      .from("chat_members")
      .select("user_id")
      .eq("chat_id", record.chat_id)
      .neq("user_id", record.sender_id);

    const userIds = (members || []).map((m: any) => m.user_id);
    if (!userIds.length) return new Response(JSON.stringify({ ok: true, sent: 0 }), { headers: { "Content-Type": "application/json" } });

    const { data: subs } = await supabase
      .from("push_subscriptions")
      .select("endpoint,p256dh,auth")
      .in("user_id", userIds);

    const { data: sender } = await supabase.from("profiles").select("name,uname").eq("id", record.sender_id).maybeSingle();
    const title = sender?.name || "VibeGram";
    const body = record.kind === "text" ? (record.text || "Новое сообщение") :
      record.kind === "image" ? "Фото" :
      record.kind === "voice" ? "Голосовое сообщение" :
      record.kind === "circle" ? "Видеосообщение" :
      record.kind === "video" ? "Видео" : "Новое сообщение";

    let sent = 0;
    for (const s of subs || []) {
      try {
        await webpush.sendNotification({
          endpoint: s.endpoint,
          keys: { p256dh: s.p256dh, auth: s.auth },
        }, JSON.stringify({ title, body, url: "/", tag: `chat-${record.chat_id}` }));
        sent++;
      } catch (e) {
        // remove dead subscriptions
        const status = (e as any)?.statusCode;
        if (status === 404 || status === 410) {
          await supabase.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
        }
      }
    }

    return new Response(JSON.stringify({ ok: true, sent }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ ok: false, error: String(e) }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});