import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import { Bot, webhookCallback } from "grammy";
import { PrismaClient } from "@prisma/client";

const { BOT_TOKEN, ADMIN_IDS = "", RENDER_EXTERNAL_URL, PORT = 3000 } = process.env;
if (!BOT_TOKEN) throw new Error("BOT_TOKEN manquant");

const DELAI_MIN = 30;
const PROTECT = process.env.PROTECT_CONTENT !== "false";
const admins = new Set(ADMIN_IDS.split(",").map((s) => Number(s.trim())));
const isAdmin = (ctx) => admins.has(ctx.from?.id);

const prisma = new PrismaClient();
const bot = new Bot(BOT_TOKEN);
const priv = bot.chatType("private");
const lien = (code) => `https://t.me/${bot.botInfo.username}?start=${code}`;

const envois = {
  video: "sendVideo",
  document: "sendDocument",
  audio: "sendAudio",
  photo: "sendPhoto",
  animation: "sendAnimation",
};

priv.command("start", async (ctx) => {
  const code = ctx.match.trim();
  if (!code) {
    return ctx.reply(
      isAdmin(ctx)
        ? "Envoyez-moi une vidéo ou un fichier pour obtenir son lien.\n/list : derniers fichiers\n/delete CODE : supprimer un lien"
        : "Bonjour ! Cliquez sur un lien de partage pour recevoir un fichier."
    );
  }

  const file = await prisma.file.findUnique({ where: { code } });
  if (!file) return ctx.reply("❌ Ce lien n'existe pas ou plus.");

  const sent = await ctx.api[envois[file.type]](ctx.chat.id, file.fileId, {
    caption: file.caption ?? undefined,
    protect_content: PROTECT,
  });

  // On programme la suppression AVANT d'envoyer l'avertissement
  const delivery = await prisma.delivery.create({
    data: {
      chatId: BigInt(ctx.chat.id),
      messageId: sent.message_id,
      code,
      deleteAt: new Date(Date.now() + DELAI_MIN * 60_000),
    },
  });

  const warning = await ctx.reply(
    `⚠️ Ce fichier sera supprimé dans ${DELAI_MIN} minutes.`
  );
  await prisma.delivery.update({
    where: { id: delivery.id },
    data: { warningId: warning.message_id },
  });
  await prisma.file.update({ where: { code }, data: { views: { increment: 1 } } });
});

priv.on(
  ["message:video", "message:document", "message:audio", "message:photo", "message:animation"],
  async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply("⛔ Seul l'administrateur peut ajouter des fichiers.");

    const m = ctx.message;
    // "animation" avant "document" : un GIF contient les deux champs
    const type = ["animation", "video", "audio", "photo", "document"].find((t) => m[t]);
    const media = type === "photo" ? m.photo.at(-1) : m[type];
    const code = crypto.randomBytes(8).toString("base64url");

    await prisma.file.create({
      data: { code, type, fileId: media.file_id, name: media.file_name, caption: m.caption },
    });
    await ctx.reply(`✅ Enregistré !\n\n🔗 ${lien(code)}`);
  }
);

priv.command("list", async (ctx) => {
  if (!isAdmin(ctx)) return;
  const files = await prisma.file.findMany({ orderBy: { id: "desc" }, take: 15 });
  if (!files.length) return ctx.reply("Aucun fichier.");
  await ctx.reply(
    files
      .map((f) => `• ${(f.name || f.caption || f.type).slice(0, 60)} (${f.views} vues)\n${lien(f.code)}\n/delete ${f.code}`)
      .join("\n\n")
  );
});

priv.command("delete", async (ctx) => {
  if (!isAdmin(ctx)) return;
  const { count } = await prisma.file.deleteMany({ where: { code: ctx.match.trim() } });
  await ctx.reply(count ? "🗑️ Lien supprimé." : "Code introuvable.");
});

bot.catch((err) => console.error("Erreur bot :", err.error));

// Balayage des suppressions arrivées à échéance
let enCours = false;
async function nettoyer() {
  if (enCours) return;
  enCours = true;
  try {
    const dus = await prisma.delivery.findMany({
      where: { deleteAt: { lte: new Date() } },
      orderBy: { deleteAt: "asc" },
      take: 50,
    });
    for (const d of dus) {
      const chatId = Number(d.chatId);
      try {
        await bot.api.deleteMessage(chatId, d.messageId);
        if (d.warningId) {
          await bot.api
            .editMessageText(chatId, d.warningId, `🗑️ Fichier supprimé. Pour le revoir : ${lien(d.code)}`)
            .catch(() => {});
        }
      } catch (e) {
        // 400/403 : message déjà supprimé ou bot bloqué. Sinon on réessaiera.
        if (e.error_code !== 400 && e.error_code !== 403) {
          console.error("Suppression à réessayer :", e.message);
          continue;
        }
      }
      await prisma.delivery.delete({ where: { id: d.id } });
    }
  } catch (e) {
    console.error("Nettoyage :", e.message);
  } finally {
    enCours = false;
  }
}

const app = express();
app.get("/", (_req, res) => res.send("Bot en ligne"));

await bot.init();

if (RENDER_EXTERNAL_URL) {
  const secretToken = crypto.createHash("sha256").update(BOT_TOKEN).digest("hex");
  app.use(express.json());
  app.post("/webhook", webhookCallback(bot, "express", { secretToken }));
  app.listen(PORT, async () => {
    await bot.api.setWebhook(`${RENDER_EXTERNAL_URL}/webhook`, { secret_token: secretToken });
    console.log("Webhook actif");
  });
} else {
  app.listen(PORT);
  await bot.api.deleteWebhook();
  bot.start();
}

nettoyer();
setInterval(nettoyer, 20_000);
