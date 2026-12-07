import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createAppServer } from "./server.mjs";

const manualReview = { status: "manual_review", topic: null, draft: null };

async function withServer(options, run) {
  const server = createAppServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/triage`;
  const post = async (body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await run(post);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
}

test("invalid input returns 400 without invoking the model", async () => {
  let calls = 0;
  await withServer({ classifyMessage: async () => { calls++; } }, async (post) => {
    for (const body of [
      "", "{", "null", "[]", '"text"', "42", "{}",
      '{"text":null}', '{"text":42}', '{"text":{}}',
      '{"text":[]}', '{"text":""}', '{"text":" \\n\\t "}',
    ]) {
      assert.deepEqual(await post(body), {
        status: 400,
        body: { status: "invalid_input" },
      }, body);
    }
  });
  assert.equal(calls, 0);
});

test("the supplied model returns all three valid topics", async () => {
  await withServer({}, async (post) => {
    for (const [text, topic] of [
      ["Когда доставка?", "delivery"],
      ["Какая стоимость?", "pricing"],
      ["Добрый день", "other"],
    ]) {
      const result = await post(JSON.stringify({ text }));
      assert.equal(result.status, 200);
      assert.equal(result.body.status, "ready");
      assert.equal(result.body.topic, topic);
      assert.ok(result.body.draft.trim());
      assert.deepEqual(Object.keys(result.body).sort(), ["draft", "status", "topic"]);
    }
  });
});

test("all supplied model failures return the exact manual-review contract", async () => {
  await withServer({}, async (post) => {
    for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
      const started = performance.now();
      assert.deepEqual(await post(JSON.stringify({ text: marker })), {
        status: 200,
        body: manualReview,
      }, marker);
      if (marker === "[timeout]") {
        assert.ok(performance.now() - started < 900, "did not wait for the 1200 ms provider delay");
      }
    }
    assert.equal((await post('{"text":"доставка"}')).body.status, "ready");
  });
});

test("invalid model shapes cannot become a ready result", async () => {
  for (const output of [
    "null", "[]", "42", '"text"', "{}",
    '{"topic":"delivery"}',
    '{"topic":"refund","draft":"Ответ"}',
    '{"topic":"delivery","draft":42}',
    '{"topic":"delivery","draft":" \\n\\t "}',
  ]) {
    await withServer({ classifyMessage: async () => output }, async (post) => {
      assert.deepEqual(await post('{"text":"Заявка"}'), {
        status: 200,
        body: manualReview,
      }, output);
    });
  }
});

test("validated fields alone are returned and whitespace is normalized", async () => {
  await withServer({
    classifyMessage: async (text) => {
      assert.equal(text, "доставка");
      return JSON.stringify({ status: "injected", topic: "delivery", draft: "  Ответ  ", extra: "ignored" });
    },
  }, async (post) => {
    assert.deepEqual(await post('{"text":"  доставка  "}'), {
      status: 200,
      body: { status: "ready", topic: "delivery", draft: "Ответ" },
    });
  });
});

test("the deadline also works when a provider ignores cancellation", async () => {
  let aborted = false;
  await withServer({
    classifyMessage: async (_text, { signal }) => {
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      return new Promise(() => {});
    },
  }, async (post) => {
    const started = performance.now();
    assert.deepEqual(await post('{"text":"Заявка"}'), { status: 200, body: manualReview });
    assert.ok(performance.now() - started < 900);
    assert.equal(aborted, true);
  });
});
