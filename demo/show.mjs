#!/usr/bin/env node

import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { runInPage, waitForDocumentReady } from "../test/tools/browser-page.mjs";
import { repoRoot, runCommand, startLocalPappice } from "../test/tools/local-pappice.mjs";

const fps = 10;
const viewport = { width: 1180, height: 936 };
const outputPath = path.resolve(repoRoot, process.env.PAPPICE_DEMO_OUTPUT || "assets/demo.gif");

await runCommand("ffmpeg", ["-version"]);
await mkdir(path.dirname(outputPath), { recursive: true });
const app = await startLocalPappice({
  emailNotifications: false,
  keepTemp: Boolean(process.env.PAPPICE_DEMO_KEEP_TMP),
  tempPrefix: "pappice-demo-",
  viewport
});
const keepFrames = Boolean(process.env.PAPPICE_DEMO_KEEP_FRAMES);
const framesDir = keepFrames ? path.join(repoRoot, "demo", ".tmp", "frames") : path.join(app.tempDir, "frames");
let frameIndex = 0;

try {
  if (keepFrames) await rm(framesDir, { force: true, recursive: true });
  await mkdir(framesDir, { recursive: true });
  await record(app.page);
  await encodeGif();
  console.log(`Generated ${path.relative(repoRoot, outputPath)}`);
} finally {
  await app.cleanup();
}

async function record(page) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    deviceScaleFactor: 1,
    height: viewport.height,
    mobile: false,
    width: viewport.width
  });
  await waitForDocumentReady(page);

  const key = await seedDemoData(page);
  await page.send("Page.navigate", { url: app.appURL + "/tickets#" + key });
  await waitForDocumentReady(page);
  await runInPage(page, async () => {
    const { waitFor } = pageTools();
    const image = await waitFor(() => document.querySelector(".attachment-image-preview"), "invoice preview");
    await image.decode();
    await document.fonts.ready;
  });
  await hold(page, 2.4);

  const reply = "I renewed the link. You can download the PDF now.";
  await runInPage(page, () => document.querySelector("#ticketDetailPane [name='body']").focus());
  for (const text of reply.match(/.{1,2}/g)) {
    await page.send("Input.insertText", { text });
    await captureFrame(page);
  }
  await hold(page, 0.9);
  await runInPage(page, async () => {
    const { openModalRoot, waitFor } = pageTools();
    document.querySelector("#ticketDetailPane [data-comment-send]").click();
    await waitFor(() => openModalRoot("Send this reply?"), "send confirmation");
  });
  await hold(page, 1.1);
  await runInPage(page, async (reply) => {
    const { submitModal, waitFor } = pageTools();
    await submitModal("Send this reply?");
    await waitFor(() => document.querySelector(".conversation-stream").textContent.includes(reply), "staff reply");
  }, reply);
  await hold(page, 2.2);

  await runInPage(page, async () => {
    const { openModalRoot, setValue, waitFor } = pageTools();
    setValue(document.querySelector("#ticketDetailPane [name='status']"), "closed");
    await waitFor(() => openModalRoot("Close this ticket?"), "close confirmation");
  });
  await hold(page, 1.6);
  await runInPage(page, async () => {
    const { submitModal, waitFor } = pageTools();
    await submitModal("Close this ticket?");
    await waitFor(() => document.querySelector(".conversation-status-change")?.textContent.includes("closed the ticket"), "ticket closed");
  });
  await hold(page, 2.6);
}

async function seedDemoData(page) {
  return runInPage(page, async () => {
    const { waitFor } = pageTools();
    await waitFor(() => !document.querySelector("#authView").hidden, "first-run setup");
    const { request } = await import("/static/api.js");
    const { state } = await import("/static/state.js");
    const password = "pappice-demo";
    const post = (url, data) => request(url, { method: "POST", body: JSON.stringify(data) });
    async function signIn(email) {
      await post("/api/logout");
      const session = await post("/api/login", { email, password });
      state.csrf = session.csrf_token;
    }

    const admin = await post("/api/setup", { display_name: "Alex Morgan", email: "alex@example.test", password });
    state.csrf = admin.csrf_token;
    const product = await post("/api/products", { key: "WEB", name: "Customer Portal" });
    async function addMember(display_name, email, role) {
      const user = await post("/api/users", { display_name, email, password, role });
      await post(`/api/products/${product.id}/members`, { user_id: user.id, role });
      return user;
    }
    const staff = await addMember("Sam Lee", "s@web.test", "staff");
    const maya = await addMember("Maya Chen", "maya@example.test", "customer");
    const leo = await addMember("Leo Costa", "leo@example.test", "customer");
    const nina = await addMember("Nina Reed", "nina@example.test", "customer");
    for (const [title, priority, requester] of [
      ["Change billing address", "normal", maya],
      ["Team invitations", "low", nina],
      ["Export order history", "normal", leo],
      ["Password reset email missing", "high", nina],
      ["Where can I find my receipts?", "low", leo],
      ["Add a second workspace", "normal", nina]
    ]) {
      await post("/api/tickets", { product_id: product.id, requester_user_id: requester.id, title, priority });
    }

    await signIn(maya.email);
    const ticket = await post("/api/tickets", {
      product_id: product.id, title: "Invoice download failed", priority: "high",
      description: "I can’t download the PDF for invoice #1042."
    });
    const path = "/api/tickets/" + ticket.id;
    await signIn(staff.email);
    await request(path, { method: "PATCH", body: JSON.stringify({
      assignee_user_id: staff.id, comment: { body: "What do you see when you click Download?" }
    }) });
    await signIn(maya.email);
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 360;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#f4f7fb";
    ctx.fillRect(0, 0, 480, 360);
    ctx.fillStyle = "#22384b";
    ctx.fillRect(0, 0, 480, 74);
    ctx.fillStyle = "#fff";
    ctx.font = "bold 28px sans-serif";
    ctx.fillText("Invoice #1042", 28, 47);
    ctx.fillRect(24, 98, 432, 234);
    ctx.fillStyle = "#fff1ea";
    ctx.fillRect(52, 134, 376, 70);
    ctx.fillStyle = "#ac411c";
    ctx.textAlign = "center";
    ctx.fillText("Download link expired", 240, 178);
    ctx.fillStyle = "#2167a5";
    ctx.fillRect(98, 234, 284, 62);
    ctx.fillStyle = "#fff";
    ctx.font = "bold 24px sans-serif";
    ctx.fillText("Download PDF", 240, 274);
    const form = new FormData();
    form.set("body", "It says the link expired.");
    form.set("attachments", await new Promise((resolve) => canvas.toBlob(resolve)), "invoice.png");
    await request(path + "/comments", { method: "POST", body: form });
    await signIn(staff.email);
    return ticket.key;
  });
}

async function hold(page, seconds) {
  const frames = Math.max(1, Math.round(seconds * fps));
  for (let index = 0; index < frames; index += 1) {
    await captureFrame(page);
    await sleep(1000 / fps);
  }
}

async function captureFrame(page) {
  const result = await page.send("Page.captureScreenshot", {
    captureBeyondViewport: false,
    format: "png",
    fromSurface: true
  });
  const filename = `frame-${String(frameIndex).padStart(4, "0")}.png`;
  frameIndex += 1;
  await writeFile(path.join(framesDir, filename), Buffer.from(result.data, "base64"));
}

async function encodeGif() {
  const scale = Math.min(viewport.width, 960);
  await runCommand("ffmpeg", [
    "-y",
    "-framerate", String(fps),
    "-i", path.join(framesDir, "frame-%04d.png"),
    "-loop", "0",
    "-vf", `fps=${fps},scale=${scale}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`,
    outputPath
  ]);
}
