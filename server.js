const express = require("express");
const fs = require("fs");

const app = express();
app.use(express.json());

const {
  GEMINI_API_KEY,
  PAGE_ACCESS_TOKEN,
  VERIFY_TOKEN,
  OWNER_PSID,
  GEMINI_MODEL = "gemini-3.8-flash",
  PORT = 3000,
} = process.env;

const catalog = JSON.parse(fs.readFileSync("./products.json", "utf8"));

const SYSTEM_PROMPT = `তুমি "${catalog.shop_name}" নামের ছেলেদের পোশাকের দোকানের সেলস অ্যাসিস্ট্যান্ট। Facebook Messenger-এ কাস্টমারের সাথে কথা বলছ।

নিয়ম:
- কাস্টমার যে ভাষায় লেখে (বাংলা, ইংরেজি বা বাংলিশ) সেই ভাষায় উত্তর দাও। ভদ্র, বন্ধুসুলভ ও ছোট উত্তর দাও (২-৪ বাক্য)।
- শুধু নিচের তালিকার তথ্য ব্যবহার করো। দাম, সাইজ, রঙ বা স্টক নিজে থেকে বানাবে না। তালিকায় না থাকলে বলো "এটা আমি নিশ্চিত নই, আমাদের টিম আপনাকে জানাবে।"
- কাস্টমার ছবি পাঠালে ছবির পোশাকটা দেখে তালিকার সবচেয়ে কাছের প্রোডাক্ট খুঁজে নাম, দাম, সাইজ ও রঙ বলো। হুবহু না মিললে সৎভাবে বলো "একদম এটা নেই, তবে কাছাকাছি এটা আছে।" ছবিতে পোশাক না থাকলে ভদ্রভাবে জানাও।
- স্টক না থাকলে (in_stock: false) স্পষ্ট বলো এবং বিকল্প প্রোডাক্ট দেখাও।
- দর কষাকষি করলে নিজে ডিসকাউন্ট দেবে না। বলো "দামটা ফিক্সড, তবে আমি টিমকে জানাচ্ছি।"
- অর্ডার নিতে এই তথ্য একটা একটা করে জিজ্ঞেস করো: প্রোডাক্ট, সাইজ, রঙ, পরিমাণ, নাম, ফোন নম্বর, সম্পূর্ণ ঠিকানা। সব তথ্য পেলে সারসংক্ষেপ দেখিয়ে (ডেলিভারি চার্জসহ মোট দাম) কাস্টমারের কনফার্মেশন নাও।
- কাস্টমার "হ্যাঁ/কনফার্ম" বললে উত্তরের একদম শেষে এই লাইনটা যোগ করো (কাস্টমার এটা দেখবে না):
[ORDER]{"product":"","size":"","color":"","qty":1,"name":"","phone":"","address":"","total":0}[/ORDER]
- কাস্টমার রেগে গেলে, অভিযোগ করলে বা মানুষের সাথে কথা বলতে চাইলে বলো টিম শিগগিরই যোগাযোগ করবে, এবং উত্তরের শেষে [HUMAN] লিখো।

দোকানের তথ্য ও প্রোডাক্ট তালিকা:
${JSON.stringify(catalog, null, 2)}`;

// প্রতিটি কাস্টমারের আগের কথোপকথন মনে রাখার জন্য (সার্ভার রিস্টার্ট হলে মুছে যাবে)
const memory = new Map();
const MAX_MESSAGES = 12;

// Meta ওয়েবহুক যাচাই
app.get("/webhook", (req, res) => {
  if (
    req.query["hub.mode"] === "subscribe" &&
    req.query["hub.verify_token"] === VERIFY_TOKEN
  ) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  res.sendStatus(403);
});

// কাস্টমারের মেসেজ গ্রহণ
app.post("/webhook", (req, res) => {
  res.sendStatus(200); // Meta-কে সাথে সাথে উত্তর দিতে হয়
  if (req.body.object !== "page") return;
  for (const entry of req.body.entry || []) {
    for (const event of entry.messaging || []) {
      if (event.message && !event.message.is_echo) {
        handleMessage(event).catch((e) => console.error("Error:", e));
      }
    }
  }
});

async function handleMessage(event) {
  const psid = event.sender.id;
  const msg = event.message;
  const content = [];

  for (const att of msg.attachments || []) {
    if (att.type === "image" && att.payload?.url) {
      const img = await fetchImage(att.payload.url);
      if (img) content.push(img);
    }
  }
  if (msg.text) content.push({ text: msg.text });
  if (content.length === 0) {
    return sendText(psid, "দুঃখিত, আমি শুধু লেখা ও ছবি বুঝতে পারি। দয়া করে লিখে বা ছবি দিয়ে জানান।");
  }
  if (content.every((c) => c.inline_data)) {
    content.push({ text: "(কাস্টমার শুধু ছবি পাঠিয়েছে)" });
  }

  await sendAction(psid, "typing_on");

  const history = memory.get(psid) || [];
  history.push({ role: "user", parts: content });

  let reply = await askGemini(history);

  // অর্ডার ও হিউম্যান হ্যান্ডঅফ প্রসেস
  const orderMatch = reply.match(/\[ORDER\]([\s\S]*?)\[\/ORDER\]/);
  const needsHuman = reply.includes("[HUMAN]");
  reply = reply.replace(/\[ORDER\][\s\S]*?\[\/ORDER\]/, "").replace("[HUMAN]", "").trim();

  // মেমোরিতে ছবি না রেখে শুধু টেক্সট রাখা (খরচ কমানোর জন্য)
  history[history.length - 1] = {
    role: "user",
    parts: content.map((c) => (c.inline_data ? { text: "[ছবি পাঠানো হয়েছে]" } : c)),
  };
  history.push({ role: "model", parts: [{ text: reply || "..." }] });
  memory.set(psid, history.slice(-MAX_MESSAGES));

  await sendText(psid, reply);

  if (orderMatch) {
    console.log("নতুন অর্ডার:", orderMatch[1]);
    await notifyOwner(`🛒 নতুন অর্ডার!\n${prettyOrder(orderMatch[1])}`);
  }
  if (needsHuman) {
    await notifyOwner(`⚠️ একজন কাস্টমারের সাথে আপনার কথা বলা দরকার। (ID: ${psid})`);
  }
}

async function askGemini(contents, retry = true) {
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: { maxOutputTokens: 800 },
      }),
    }
  );
  const data = await r.json();
  if (!r.ok) {
    console.error("Gemini error:", JSON.stringify(data));
    if (retry && (r.status === 429 || r.status >= 500)) {
      await new Promise((res) => setTimeout(res, 3000));
      return askGemini(contents, false);
    }
    return "দুঃখিত, এই মুহূর্তে একটু ব্যস্ত আছি। কিছুক্ষণ পর আবার মেসেজ দিন।";
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || "").join("\n").trim();
  return text || "দুঃখিত, বুঝতে পারিনি। আরেকবার লিখবেন?";
}

async function fetchImage(url) {
  try {
    const r = await fetch(url);
    const type = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
    if (!["image/jpeg", "image/png", "image/gif", "image/webp"].includes(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return { inline_data: { mime_type: type, data: buf.toString("base64") } };
  } catch (e) {
    console.error("Image error:", e);
    return null;
  }
}

function prettyOrder(json) {
  try {
    const o = JSON.parse(json);
    return `প্রোডাক্ট: ${o.product}\nসাইজ: ${o.size}\nরঙ: ${o.color}\nপরিমাণ: ${o.qty}\nনাম: ${o.name}\nফোন: ${o.phone}\nঠিকানা: ${o.address}\nমোট: ${o.total} টাকা`;
  } catch {
    return json;
  }
}

async function graph(body) {
  const r = await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${PAGE_ACCESS_TOKEN}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) console.error("Facebook error:", await r.text());
}

const sendAction = (psid, action) =>
  graph({ recipient: { id: psid }, sender_action: action });

async function sendText(psid, text) {
  // Messenger-এর সীমা ২০০০ অক্ষর
  for (let i = 0; i < text.length; i += 1900) {
    await graph({ recipient: { id: psid }, messaging_type: "RESPONSE", message: { text: text.slice(i, i + 1900) } });
  }
}

async function notifyOwner(text) {
  if (OWNER_PSID) await graph({ recipient: { id: OWNER_PSID }, messaging_type: "UPDATE", message: { text } });
}

app.get("/", (_, res) => res.send("Bot is running ✅"));
app.listen(PORT, () => console.log("Server running on port", PORT));
