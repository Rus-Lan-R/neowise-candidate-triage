import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "The page must contain its UI script");
const manualReview = "Не удалось подготовить ответ. Обработайте заявку вручную.";

function element() {
  const handlers = new Map();
  return {
    value: "",
    textContent: "",
    disabled: false,
    attributes: {},
    addEventListener(name, handler) { handlers.set(name, handler); },
    setAttribute(name, value) { this.attributes[name] = value; },
    emit(name) { return handlers.get(name)?.({ preventDefault() {} }); },
  };
}

function page(fetch) {
  const form = element();
  const message = element();
  const button = element();
  const result = element();
  const elements = { form, "#message": message, button, "#result": result };
  const document = {
    querySelector(selector) {
      assert.ok(elements[selector], `Unexpected selector: ${selector}`);
      return elements[selector];
    },
  };
  vm.runInNewContext(script, { document, fetch });
  return {
    form, message, button, result,
    input(text) { message.value = text; message.emit("input"); },
    submit() { return form.emit("submit"); },
  };
}

function reply(body, status = 200) {
  return { status, async json() { return body; } };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("blank input is rejected before fetch; submitted text is trimmed", async () => {
  const requests = [];
  const ui = page(async (url, options) => {
    requests.push({ url, options });
    return reply({ status: "ready", topic: "pricing", draft: "  Стоимость уточнит менеджер.  " });
  });
  ui.input(" \n\t ");
  await ui.submit();
  assert.equal(requests.length, 0);
  assert.equal(ui.result.textContent, "Введите текст заявки.");
  assert.equal(ui.button.disabled, false);

  ui.input("  Сколько стоит?  ");
  await ui.submit();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/triage");
  assert.equal(requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].options.body), { text: "Сколько стоит?" });
  assert.equal(ui.result.textContent, "Тема: Стоимость\n\nЧерновик ответа:\nСтоимость уточнит менеджер.");
  assert.equal(ui.button.disabled, false);
  assert.equal(ui.form.attributes["aria-busy"], "false");
});

test("ready renders every allowed topic and draft as text", async (t) => {
  for (const [topic, label] of [["delivery", "Доставка"], ["pricing", "Стоимость"], ["other", "Другое"]]) {
    await t.test(topic, async () => {
      const draft = "<script>Это текст черновика</script>";
      const ui = page(async () => reply({ status: "ready", topic, draft }));
      ui.input("Заявка");
      await ui.submit();
      assert.equal(ui.result.textContent, `Тема: ${label}\n\nЧерновик ответа:\n${draft}`);
    });
  }
});

test("a previous ready draft is cleared for manual review and every failure", async (t) => {
  const failures = [
    ["manual review", async () => reply({ status: "manual_review", topic: null, draft: null })],
    ["HTTP 400", async () => reply({ status: "invalid_input" }, 400)],
    ["HTTP 500", async () => reply({}, 500)],
    ["ready requires HTTP 200", async () => reply({ status: "ready", topic: "other", draft: "Новый ответ" }, 201)],
    ["unknown topic", async () => reply({ status: "ready", topic: "billing", draft: "Новый ответ" })],
    ["topic requires a string", async () => reply({ status: "ready", topic: ["delivery"], draft: "Новый ответ" })],
    ["inherited object key is not a topic", async () => reply({ status: "ready", topic: "toString", draft: "Новый ответ" })],
    ["blank draft", async () => reply({ status: "ready", topic: "other", draft: " \n " })],
    ["non-string draft", async () => reply({ status: "ready", topic: "other", draft: 12 })],
    ["unknown status", async () => reply({ status: "pending", topic: "other", draft: "Новый ответ" })],
    ["null response", async () => reply(null)],
    ["array response", async () => reply([])],
    ["malformed JSON", async () => ({ status: 200, async json() { throw new SyntaxError("Bad JSON"); } })],
    ["network failure", async () => { throw new Error("Offline"); }],
  ];
  for (const [name, fail] of failures) {
    await t.test(name, async () => {
      let calls = 0;
      const ui = page(async () => ++calls === 1
        ? reply({ status: "ready", topic: "delivery", draft: "Старый черновик" })
        : fail());
      ui.input("Заявка");
      await ui.submit();
      assert.match(ui.result.textContent, /Старый черновик/);

      // Resubmit without an input event: the submit handler must clear stale output too.
      const pending = ui.submit();
      assert.equal(ui.button.disabled, true);
      assert.equal(ui.form.attributes["aria-busy"], "true");
      assert.doesNotMatch(ui.result.textContent, /Старый черновик/);
      await pending;
      assert.equal(ui.result.textContent, manualReview);
      assert.equal(ui.button.disabled, false);
      assert.equal(ui.form.attributes["aria-busy"], "false");
    });
  }
});

test("editing input clears a completed result", async () => {
  const ui = page(async () => reply({ status: "ready", topic: "other", draft: "Готовый ответ" }));
  ui.input("Первая заявка");
  await ui.submit();
  assert.match(ui.result.textContent, /Готовый ответ/);
  ui.input("Изменённая заявка");
  assert.equal(ui.result.textContent, "");
});

test("editing input invalidates an in-flight request even without another submit", async () => {
  const waiting = deferred();
  const ui = page(() => waiting.promise);
  ui.input("Первая заявка");
  const pending = ui.submit();
  assert.equal(ui.button.disabled, true);
  ui.input("Изменённая заявка");
  assert.equal(ui.result.textContent, "");
  assert.equal(ui.button.disabled, false);
  waiting.resolve(reply({ status: "ready", topic: "delivery", draft: "Устаревший ответ" }));
  await pending;
  assert.equal(ui.result.textContent, "");
  assert.equal(ui.button.disabled, false);
});

test("out-of-order responses cannot replace the latest result", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const ui = page(() => ++calls === 1 ? first.promise : second.promise);
  ui.input("Первая заявка");
  const firstSubmit = ui.submit();
  ui.input("Вторая заявка");
  const secondSubmit = ui.submit();
  second.resolve(reply({ status: "ready", topic: "pricing", draft: "Актуальный ответ" }));
  await secondSubmit;
  const latestResult = ui.result.textContent;
  assert.match(latestResult, /Актуальный ответ/);
  first.resolve(reply({ status: "ready", topic: "delivery", draft: "Устаревший ответ" }));
  await firstSubmit;
  assert.equal(ui.result.textContent, latestResult);
  assert.equal(ui.button.disabled, false);
});

test("an old request finishing cannot stop the current loading state", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const ui = page(() => ++calls === 1 ? first.promise : second.promise);
  ui.input("Первая заявка");
  const firstSubmit = ui.submit();
  ui.input("Вторая заявка");
  const secondSubmit = ui.submit();
  first.resolve(reply({ status: "manual_review", topic: null, draft: null }));
  await firstSubmit;
  assert.equal(ui.button.disabled, true);
  assert.equal(ui.form.attributes["aria-busy"], "true");
  assert.equal(ui.result.textContent, "Готовим черновик…");
  second.resolve(reply({ status: "ready", topic: "other", draft: "Актуальный ответ" }));
  await secondSubmit;
  assert.match(ui.result.textContent, /Актуальный ответ/);
  assert.equal(ui.button.disabled, false);
});

test("input changes while JSON is being parsed also invalidate the response", async () => {
  const body = deferred();
  let parsing;
  const startedParsing = new Promise((resolve) => { parsing = resolve; });
  const ui = page(async () => ({ status: 200, json() { parsing(); return body.promise; } }));
  ui.input("Первая заявка");
  const pending = ui.submit();
  await startedParsing;
  ui.input("Изменённая заявка");
  body.resolve({ status: "ready", topic: "other", draft: "Устаревший ответ" });
  await pending;
  assert.equal(ui.result.textContent, "");
  assert.equal(ui.button.disabled, false);
});
