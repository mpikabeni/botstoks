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

// ---------- Interface ----------
// Couleurs Telegram : primary = bleu, success = vert, danger = rouge
const btn = (text, style, action) => ({ text, style, ...action });
const clavier = (...rows) => ({ inline_keyboard: rows });
const html = (reply_markup) => ({ parse_mode: "HTML", reply_markup });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const EFFET_FETE = "5046509860389126442"; // 🎉 animation plein écran (chat privé)

const menu = (ctx) =>
  clavier(
    [btn("📖 Comment ça marche ?", "primary", { callback_data: "aide" })],
    ...(isAdmin(ctx) ? [[btn("📂 Mes fichiers", "success", { callback_data: "liste" })]] : [])
  );

const accueil = (ctx) =>
  `👋 <b>Bienvenue !</b>\n\n📦 Je garde vos vidéos et fichiers et je les envoie grâce à un lien.` +
  (isAdmin(ctx)
    ? `\n\n👑 <b>Admin :</b> envoyez-moi un fichier pour créer son lien.`
    : `\n\n👉 Cliquez sur un lien de partage pour commencer.`);

const AIDE =
  `📖 <b>Comment ça marche ?</b>\n\n` +
  `1️⃣ Cliquez sur le lien partagé\n2️⃣ Appuyez sur <b>Démarrer</b>\n3️⃣ Regardez votre fichier\n\n` +
  `⏱ Il est supprimé de la conversation après <b>${DELAI_MIN} minutes</b>.\n` +
  `🔄 Pour le revoir, il suffit de recliquer sur le lien.`;

const compte = (min) => {
  const pleins = Math.ceil((min / DELAI_MIN) * 10);
  const pastille = min > 10 ? "🟩" : min > 3 ? "🟨" : "🟥";
  return `⚠️ <b>Ce fichier sera supprimé dans ${min} min</b>\n\n${pastille.repeat(pleins)}${"⬜".repeat(10 - pleins)}\n\n<i>Regardez-le avant la fin du compte à rebours.</i>`;
};
const boutonsCompte = (id) =>
  clavier([
    btn("🗑️ Supprimer maintenant", "danger", { callback_data: `now:${id}` }),
    btn("❓ Aide", "primary", { callback_data: "aide" }),
  ]);

async function animation(ctx) {
  const m = await ctx.reply("🔍 Recherche du fichier…\n▰▱▱▱▱");
  for (const etape of ["📦 Préparation…\n▰▰▰▱▱", "🚀 Envoi…\n▰▰▰▰▰"]) {
    await pause(500);
    await ctx.api.editMessageText(ctx.chat.id, m.message_id, etape).catch(() => {});
  }
  return () => ctx.api.deleteMessage(ctx.chat.id, m.message_id).catch(() => {});
}

async function listeFichiers(ctx) {
  if (!isAdmin(ctx)) return;
  const files = await prisma.file.findMany({ orderBy: { id: "desc" }, take: 15 });
  if (!files.length) return ctx.reply("📭 Aucun fichier pour le moment.");
  await ctx.reply(
    files.map((f) => `• ${(f.name || f.caption || f.type).slice(0, 60)} (${f.views} vues)\n${lien(f.code)}\n/delete ${f.code}`).join("\n\n")
  );
}

// ---------- Commandes ----------
priv.command("start", async (ctx) => {
  const code = ctx.match.trim();
  if (!code) return ctx.reply(accueil(ctx), html(menu(ctx)));

  const file = await prisma.file.findUnique({ where: { code } });
  if (!file) return ctx.reply("❌ Ce lien n'existe pas ou plus.");

  const fin = await animation(ctx);
  await ctx.replyWithChatAction("upload_document");
  const sent = await ctx.api[envois[file.type]](ctx.chat.id, file.fileId, {
    caption: file.caption ?? undefined,
    protect_content: PROTECT,
  });
  await fin();

  // On programme la suppression AVANT d'envoyer l'avertissement
  const delivery = await prisma.delivery.create({
    data: {
      chatId: BigInt(ctx.chat.id),
      messageId: sent.message_id,
      code,
      deleteAt: new Date(Date.now() + DELAI_MIN * 60_000),
    },
  });

  const opts = html(boutonsCompte(delivery.id));
  const warning = await ctx
    .reply(compte(DELAI_MIN), { ...opts, message_effect_id: EFFET_FETE })
    .catch(() => ctx.reply(compte(DELAI_MIN), opts));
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
    await ctx.reply(
      `✅ <b>Fichier enregistré !</b>\n\n🔗 ${lien(code)}\n\nPartagez ce lien avec vos utilisateurs.`,
      html(
        clavier(
          [btn("📤 Partager", "success", { url: `https://t.me/share/url?url=${encodeURIComponent(lien(code))}` })],
          [
            btn("📋 Copier", "primary", { copy_text: { text: lien(code) } }),
            btn("🗑️ Supprimer", "danger", { callback_data: `ask:${code}` }),
          ]
        )
      )
    );
  }
);

priv.command("list", listeFichiers);
priv.command("help", (ctx) => ctx.reply(AIDE, html(menu(ctx))));

// ---------- Boutons ----------
bot.callbackQuery("aide", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply(AIDE, html());
});

bot.callbackQuery("liste", async (ctx) => {
  await ctx.answerCallbackQuery();
  await listeFichiers(ctx);
});

bot.callbackQuery(/^now:(\d+)$/, async (ctx) => {
  const { count } = await prisma.delivery.updateMany({
    where: { id: Number(ctx.match[1]), chatId: BigInt(ctx.chat.id) },
    data: { deleteAt: new Date() },
  });
  await ctx.answerCallbackQuery(count ? "🗑️ Suppression…" : "Déjà supprimé");
  await nettoyer();
});

bot.callbackQuery(/^(ask|del|keep):(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCallbackQuery("⛔ Réservé à l'admin");
  const [, action, code] = ctx.match;
  await ctx.answerCallbackQuery();
  if (action === "del") {
    await prisma.file.deleteMany({ where: { code } });
    return ctx.editMessageText("🗑️ Lien supprimé.");
  }
  const boutons =
    action === "ask"
      ? [
          btn("Oui, supprimer", "danger", { callback_data: `del:${code}` }),
          btn("Annuler", "primary", { callback_data: `keep:${code}` }),
        ]
      : [
          btn("📋 Copier", "primary", { copy_text: { text: lien(code) } }),
          btn("🗑️ Supprimer", "danger", { callback_data: `ask:${code}` }),
        ];
  await ctx.editMessageReplyMarkup({ reply_markup: clavier(boutons) });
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
            .editMessageText(
              chatId,
              d.warningId,
              "🗑️ <b>Fichier supprimé</b>\n\nVous voulez le revoir ? Appuyez sur le bouton.",
              html(clavier([btn("🔄 Revoir le fichier", "success", { url: lien(d.code) })]))
            )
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
    // Compte à rebours : toutes les 5 min, puis chaque minute à la fin
    const actifs = await prisma.delivery.findMany({
      where: { deleteAt: { gt: new Date() }, warningId: { not: null } },
    });
    for (const d of actifs) {
      const reste = Math.ceil((d.deleteAt.getTime() - Date.now()) / 60_000);
      const palier = reste > 5 ? Math.ceil(reste / 5) * 5 : reste;
      if (palier >= d.shown) continue;
      await bot.api
        .editMessageText(Number(d.chatId), d.warningId, compte(palier), html(boutonsCompte(d.id)))
        .catch(() => {});
      await prisma.delivery.updateMany({ where: { id: d.id }, data: { shown: palier } });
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
await bot.api.setMyCommands([
  { command: "start", description: "🏠 Accueil" },
  { command: "help", description: "📖 Comment ça marche" },
]);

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
