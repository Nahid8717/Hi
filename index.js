import { Telegraf } from "telegraf";
import mongoose from "mongoose";
import fetch from "node-fetch";
import express from "express";

// ====== CONFIG (Environment variables মধ্যে রাখো) ======
const BOT_TOKEN = process.env.BOT_TOKEN;         // Telegram bot token
const ADMIN_ID = process.env.ADMIN_ID;           // তোমার Telegram ID (string বা number)
const GPLINKS_API = process.env.GPLINKS_API;     // gplinks API key
const MONGO_URI = process.env.MONGO_URI;         // MongoDB connection string
const BASE_URL = process.env.BASE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);
const PORT = process.env.PORT || 3000;
const VERIFY_DURATION_MS = 3 * 60 * 60 * 1000;   // 3 hours in ms

if (!BOT_TOKEN || !ADMIN_ID || !GPLINKS_API || !MONGO_URI) {
  console.error("Missing required environment variables. Set BOT_TOKEN, ADMIN_ID, GPLINKS_API, MONGO_URI.");
  process.exit(1);
}

// ====== Bot & DB & Server init ======
const bot = new Telegraf(BOT_TOKEN);
const app = express();

// ====== Mongoose Schemas ======
const userSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  lastVerified: { type: Date, default: null },
  sentVideos: [
    {
      videoId: String,
      messageId: Number,
      date: Date
    }
  ]
});

const videoSchema = new mongoose.Schema({
  videoId: { type: String, required: true, unique: true },
  fileId: { type: String, required: true },
  uploadedAt: { type: Date, default: Date.now }
});

const User = mongoose.model("User", userSchema);
const Video = mongoose.model("Video", videoSchema);

// ====== Connect to MongoDB ======
mongoose.connect(MONGO_URI, { })
  .then(() => console.log("✅ MongoDB connected"))
  .catch(err => {
    console.error("❌ MongoDB connection error:", err);
    process.exit(1);
  });

// ====== Helper: check verification by userId ======
async function isVerifiedById(userId) {
  const user = await User.findOne({ userId });
  if (!user || !user.lastVerified) return false;
  return (Date.now() - user.lastVerified.getTime()) < VERIFY_DURATION_MS;
}

// ====== Helper: GPLinks shortener ======
async function shortenLink(url) {
  try {
    const res = await fetch(`https://gplinks.in/api?api=${GPLINKS_API}&url=${encodeURIComponent(url)}`);
    const data = await res.json();
    // API returns property like `shortenedUrl` (if available)
    return data?.shortenedUrl || url;
  } catch (e) {
    console.error("gplinks error:", e);
    return url;
  }
}

// ====== ADMIN: /upload flow ======
// Admin types /upload -> bot asks "send a video"
bot.command("upload", async (ctx) => {
  if (ctx.from.id.toString() !== ADMIN_ID.toString()) {
    return ctx.reply("❌ এই কমান্ড শুধুমাত্র অ্যাডমিন ব্যবহার করতে পারবেন।");
  }
  return ctx.reply("📤 আমাকে এখন একটি ভিডিও পাঠান (নন-অডিও) — আমি লিংক বানিয়ে দেব।");
});

// When admin sends a video, save file_id and generate videoId + reply link
bot.on("video", async (ctx) => {
  try {
    if (ctx.from.id.toString() !== ADMIN_ID.toString()) return; // only admin-upload handled
    const fileId = ctx.message.video.file_id;
    const videoId = Math.random().toString(36).slice(2, 10); // random 8-char id

    await Video.create({ videoId, fileId });

    const link = `https://t.me/${ctx.botInfo.username}?start=${videoId}`;
    await ctx.reply(`✅ ভিডিও রেকর্ড করা হয়েছে। শেয়ার করার লিংক:\n${link}`);
  } catch (err) {
    console.error("Upload handler error:", err);
    ctx.reply("❌ ভিডিও সেভ করতে সমস্যা হয়েছে। লোগ দেখো।");
  }
});

// ====== Start handler (deep link handling) ======
bot.start(async (ctx) => {
  try {
    const parts = ctx.message.text.split(" ");
    // if no payload, normal welcome
    if (parts.length < 2) {
      return ctx.reply("👋 স্বাগতম! চ্যানেলের লিংক থেকে ভিডিও দেখতে এসেছো? লিংক থেকে আসলে বট স্বয়ংক্রিয়ভাবে চেক করবে।");
    }

    const videoId = parts[1].trim();
    const video = await Video.findOne({ videoId });
    if (!video) return ctx.reply("❌ এই ভিডিও লিংকটি খুঁজে পাওয়া যায়নি।");

    const userId = ctx.from.id;

    // ensure user record exists
    let user = await User.findOne({ userId });
    if (!user) {
      user = new User({ userId, lastVerified: null, sentVideos: [] });
      await user.save();
    }

    const verified = await isVerifiedById(userId);
    if (!verified) {
      // Build callback URL including video id so after verify user can come back
      if (!BASE_URL) {
        return ctx.reply("⚠️ সার্ভার BASE_URL কনফিগ সেট করা নেই — অ্যাডমিনকে বলো সেট করতে।");
      }
      const callbackUrl = `${BASE_URL}/verify/${userId}?v=${encodeURIComponent(videoId)}`;
      const shortLink = await shortenLink(callbackUrl);

      return ctx.reply(
        "⚠️ আপনি এখনও ভেরিফাই হন নি। ভিডিও দেখতে হলে ভেরিফাই করুন:",
        {
          reply_markup: {
            inline_keyboard: [[{ text: "✅ VERIFY NOW", url: shortLink }]]
          }
        }
      );
    }

    // Verified -> send video and store message id for potential deletion
    const sent = await ctx.replyWithVideo(video.fileId, { caption: "🎬 আপনার ভিডিও" });
    const messageId = sent?.message_id || sent?.message?.message_id;

    // push into user's sentVideos
    await User.updateOne(
      { userId },
      { $push: { sentVideos: { videoId: video.videoId, messageId: messageId, date: new Date() } } },
      { upsert: true }
    );

  } catch (err) {
    console.error("Start handler error:", err);
    ctx.reply("❌ সমস্যা হয়েছে। পরে আবার চেষ্টা করুন।");
  }
});

// ====== /video command (alternative) ======
bot.command("video", async (ctx) => {
  try {
    const userId = ctx.from.id;
    // send last uploaded video if any
    const lastVideo = await Video.findOne({}, { }, { sort: { uploadedAt: -1 } }); // latest
    if (!lastVideo) return ctx.reply("➖ এখন পর্যন্ত কোনো ভিডিও পাওয়া যায়নি।");

    if (!(await isVerifiedById(userId))) {
      const callbackUrl = `${BASE_URL}/verify/${userId}?v=${encodeURIComponent(lastVideo.videoId)}`;
      const shortLink = await shortenLink(callbackUrl);
      return ctx.reply(
        "⚠️ প্রথমে ভেরিফাই করুন!",
        { reply_markup: { inline_keyboard: [[{ text: "✅ VERIFY NOW", url: shortLink }]] } }
      );
    }

    const sent = await ctx.replyWithVideo(lastVideo.fileId, { caption: "🎬 আপনার ভিডিও" });
    const messageId = sent?.message_id || sent?.message?.message_id;

    await User.updateOne(
      { userId },
      { $push: { sentVideos: { videoId: lastVideo.videoId, messageId, date: new Date() } } },
      { upsert: true }
    );

  } catch (err) {
    console.error("/video error:", err);
    ctx.reply("❌ সমস্যা হয়েছে। পরে চেষ্টা করুন।");
  }
});

// ====== Admin: /deletevideos ======
bot.command("deletevideos", async (ctx) => {
  if (ctx.from.id.toString() !== ADMIN_ID.toString()) {
    return ctx.reply("❌ এই কমান্ড শুধুমাত্র অ্যাডমিন ব্যবহার করতে পারবেন।");
  }

  await ctx.reply("🗑️ ডিলিট শুরু করা হচ্ছে — অনুগ্রহ করে কনসোল চেক করুন।");

  const allUsers = await User.find({});

  for (const u of allUsers) {
    const chatId = u.userId;
    if (!u.sentVideos || u.sentVideos.length === 0) continue;

    for (const sv of u.sentVideos) {
      try {
        if (sv.messageId) {
          await bot.telegram.deleteMessage(chatId, sv.messageId);
          console.log(`Deleted msg ${sv.messageId} for user ${chatId}`);
        }
      } catch (e) {
        // ignore if can't delete (message already deleted or privacy settings)
        console.warn(`Could not delete message ${sv.messageId} for ${chatId}:`, e.message || e);
      }
    }

    // Clear user's sentVideos and reset verification
    await User.updateOne({ userId: chatId }, { $set: { sentVideos: [], lastVerified: null } });
  }

  ctx.reply("✅ সব ইউজারের বট-চ্যাট থেকে সেভ করা ভিডিও মেসেজগুলো ডিলিট করার চেষ্টা করা হয়েছে এবং ভেরিফিকেশন রিসেট করা হয়েছে।");
});

// ====== Express route: /verify/:id?v=videoId (GPLinks redirect will hit this) ======
app.get("/verify/:id", async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const videoId = req.query.v || ""; // optional

    // update lastVerified
    await User.updateOne({ userId }, { $set: { lastVerified: new Date() } }, { upsert: true });

    // create a simple HTML page with a button to go back to the bot and open the video link
    // get bot username
    let botUsername = (await bot.telegram.getMe()).username;

    const returnLink = videoId ? `https://t.me/${botUsername}?start=${encodeURIComponent(videoId)}` : `https://t.me/${botUsername}`;

    const html = `
      <html>
        <head><meta charset="utf-8"><title>Verification complete</title></head>
        <body style="font-family: Arial, sans-serif; text-align:center; padding:40px;">
          <h2>✅ ভেরিফিকেশন সম্পন্ন হয়েছে!</h2>
          <p>টেলিগ্রামে ফিরে যান এবং লিংকে ক্লিক করলে আপনি ভিডিওটি দেখতে পারবেন।</p>
          <a href="${returnLink}" style="display:inline-block;margin-top:20px;padding:12px 20px;background:#2b6ef6;color:#fff;text-decoration:none;border-radius:6px;">🔙 টেলিগ্রামে ফিরে যান</a>
        </body>
      </html>
    `;
    res.setHeader("Content-Type", "text/html");
    res.send(html);
  } catch (err) {
    console.error("/verify error:", err);
    res.status(500).send("Server error");
  }
});

// ====== simple root ======
app.get("/", (req, res) => res.send("Bot server is running"));

// ====== Start bot and server ======
(async () => {
  try {
    await bot.launch();
    app.listen(PORT, () => console.log(`🌐 Server running on port ${PORT}`));
    console.log("🤖 Bot launched");
  } catch (e) {
    console.error("Startup error:", e);
  }
})();

// Graceful stop
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
