import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Pastes a real clipboard image with real keys into the desktop webview, and reads it the way the composer does. */
export async function checkClipboardImage(program) {
  const scratch = await mkdtemp(join(tmpdir(), "lunee-clipboard-"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  let pasted;
  const result = new Promise((done) => { pasted = done; });
  let ready;
  const focused = new Promise((done) => { ready = done; });
  const page = createServer(async (request, response) => {
    if (request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      response.end();
      if (request.url === "/ready") ready();
      else pasted({ headers: request.headers, body: Buffer.concat(chunks) });
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><title>Lunee</title><textarea autofocus></textarea><script>
      const area = document.querySelector("textarea");
      area.focus();
      addEventListener("focus", () => area.focus());
      area.addEventListener("paste", async (event) => {
        const headers = { "x-page-files": String(event.clipboardData.files.length), "x-text": String(event.clipboardData.getData("text/plain").length) };
        try {
          await fetch("/pasted", { method: "POST", headers, body: await window.__TAURI_INTERNALS__.invoke("clipboard_image") });
        } catch (error) {
          await fetch("/pasted", { method: "POST", headers: { ...headers, "x-error": encodeURIComponent(String(error)) } });
        }
      });
      fetch("/ready", { method: "POST" });
    </script>`);
  });
  const children = [];
  try {
    page.listen(0, "127.0.0.1");
    await once(page, "listening");
    const helper = join(scratch, "clipboard");
    execFileSync("cc", ["-x", "c", "-", "-o", helper, "-lxdo", "-lX11"], { input: `
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <xdo.h>

static Window find(Display *display, Window parent) {
    Window root, above, *children = NULL, found = 0;
    unsigned int count = 0;
    char *name = NULL;
    XWindowAttributes attributes;
    if (XFetchName(display, parent, &name) && name) {
        int matches = !strcmp(name, "Lunee") && XGetWindowAttributes(display, parent, &attributes)
            && attributes.map_state == IsViewable && attributes.width > 100;
        XFree(name);
        if (matches) return parent;
    }
    if (!XQueryTree(display, parent, &root, &above, &children, &count)) return 0;
    for (unsigned int i = 0; i < count && !found; i++) found = find(display, children[i]);
    if (children) XFree(children);
    return found;
}

/* Owns the clipboard with a PNG from stdin, focuses the Lunee window and presses Ctrl+V. */
int main(void) {
    static unsigned char image[65536];
    size_t size = fread(image, 1, sizeof image, stdin);
    Display *display = XOpenDisplay(NULL);
    xdo_t *xdo = xdo_new(NULL);
    if (!display || !xdo) return 1;
    Window target = find(display, DefaultRootWindow(display));
    if (!target) return fprintf(stderr, "The desktop window is not on screen\\n"), 1;
    Window owner = XCreateSimpleWindow(display, DefaultRootWindow(display), 0, 0, 1, 1, 0, 0, 0);
    Atom clipboard = XInternAtom(display, "CLIPBOARD", False);
    Atom targets = XInternAtom(display, "TARGETS", False);
    Atom png = XInternAtom(display, "image/png", False);
    XSetSelectionOwner(display, clipboard, owner, CurrentTime);
    XSetInputFocus(display, target, RevertToParent, CurrentTime);
    XSync(display, False);
    xdo_send_keysequence_window(xdo, CURRENTWINDOW, "ctrl+v", 12000);
    for (;;) {
        XEvent event;
        XNextEvent(display, &event);
        if (event.type != SelectionRequest) continue;
        XSelectionRequestEvent *request = &event.xselectionrequest;
        XSelectionEvent reply = {0};
        reply.type = SelectionNotify;
        reply.requestor = request->requestor;
        reply.selection = request->selection;
        reply.target = request->target;
        reply.time = request->time;
        reply.property = request->property;
        if (request->target == targets) {
            Atom offered[] = { targets, png };
            XChangeProperty(display, request->requestor, request->property, XA_ATOM, 32, PropModeReplace, (unsigned char *)offered, 2);
        } else if (request->target == png) {
            XChangeProperty(display, request->requestor, request->property, png, 8, PropModeReplace, image, size);
        } else {
            reply.property = None;
        }
        XSendEvent(display, request->requestor, False, NoEventMask, (XEvent *)&reply);
        XFlush(display);
    }
}
` });
    const url = `http://127.0.0.1:${page.address().port}/`;
    const app = spawn(resolve(program), [], {
      env: {
        ...process.env, HOME: scratch, LUNEE_HOME: join(scratch, "core"), LUNEE_DESKTOP_URL: url, GDK_BACKEND: "x11",
        XDG_CACHE_HOME: join(scratch, "cache"), XDG_CONFIG_HOME: join(scratch, "config"), XDG_DATA_HOME: join(scratch, "data"),
        LIBGL_ALWAYS_SOFTWARE: "1", WEBKIT_DISABLE_DMABUF_RENDERER: "1",
      },
      cwd: scratch, detached: true, stdio: ["ignore", "ignore", "inherit"],
    });
    children.push(app);
    await Promise.race([focused, delay(30_000).then(() => { throw new Error("The desktop window did not load the page"); })]);
    await delay(1000);
    const keys = spawn(helper, [], { stdio: ["pipe", "inherit", "inherit"] });
    children.push(keys);
    keys.stdin.end(png);
    const { headers, body } = await Promise.race([
      result, delay(20_000).then(() => { throw new Error("Pasting did not reach the page"); }),
    ]);
    assert.equal(headers["x-error"], undefined, decodeURIComponent(headers["x-error"] ?? ""));
    assert.equal(headers["x-text"], "0");
    assert(body.equals(png), `The pasted image arrives unchanged, got ${body.length} bytes`);
    console.log(`Clipboard image passed; the page itself was given ${headers["x-page-files"]} file(s).`);
  } finally {
    for (const child of children) {
      if (child.exitCode != null || child.signalCode != null) continue;
      const exited = once(child, "exit");
      try { process.kill(child.spawnargs[0] === resolve(program) ? -child.pid : child.pid, "SIGKILL"); } catch {}
      await exited;
    }
    page.closeAllConnections();
    page.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (import.meta.filename === process.argv[1]) await checkClipboardImage(process.argv[2]);
