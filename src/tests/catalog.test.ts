import assert from "node:assert/strict";
import test from "node:test";
import {
  BUNDLED_MODELS,
  CatalogService,
  normalizeLivePayload,
  pickDefaultImageModel,
  supportsMessagesOnly,
} from "../catalog/index.js";
import { buildRawMockCatalogPayload, startMockNormaHubServer } from "./fixture.js";

test("normalizeLivePayload strips video models, /v1/video, normalizes vendors and 0E-10 prices", () => {
  const raw = buildRawMockCatalogPayload();
  const { models, updatedAt } = normalizeLivePayload(raw);

  assert.equal(updatedAt, "2026-12-05T18:00:00Z");
  assert.equal(
    models.some((m) => m.id.includes("video")),
    false,
  );

  const grokImg = models.find((m) => m.id === "grok-imagine-image");
  assert.ok(grokImg);
  assert.equal(grokImg.category, "image");
  assert.equal(grokImg.endpoints.includes("/v1/video"), false);
  assert.equal(grokImg.pricing.inputPer1M, null);
  assert.equal(grokImg.pricing.outputPer1M, null);
  assert.equal(grokImg.pricing.imagePerGeneration, 0.05);

  const gemini = models.find((m) => m.id === "gemini-4-carbon");
  assert.ok(gemini);
  assert.equal(gemini.vendor, "Google");
  assert.equal(gemini.name, "Gemini 4 Carbon");

  const opus = models.find((m) => m.id === "claude-opus-5-5");
  assert.ok(opus);
  assert.equal(supportsMessagesOnly(opus), true);
  assert.equal(opus.pricing.effectiveCacheDiscountPct, 80);

  const nullLlm = models.find((m) => m.id === "null-priced-llm");
  assert.ok(nullLlm);
  assert.equal(nullLlm.pricing.inputPer1M, null);
  assert.equal(nullLlm.pricing.outputPer1M, null);
});

test("CatalogService uses failure cooldown to prevent fetch stampede", async () => {
  const mock = await startMockNormaHubServer({ catalogMode: "http500" });
  try {
    let clock = 1_000_000;
    const service = new CatalogService({
      catalogUrl: mock.catalogUrl,
      failureCooldownMs: 30_000,
      bundledModels: normalizeLivePayload(buildRawMockCatalogPayload()).models,
      now: () => clock,
    });

    const first = await service.getCatalog();
    assert.equal(first.source, "bundled");
    assert.ok(first.warning);
    const initialCalls = mock.state.requests.length;
    assert.equal(initialCalls, 2); // 1 initial + 1 retry

    // Immediate second call stays on cooldown: 0 extra HTTP fetches.
    const second = await service.getCatalog();
    assert.equal(second.source, "bundled");
    assert.equal(mock.state.requests.length, initialCalls);

    // Advance past cooldown and restore upstream.
    clock += 31_000;
    mock.state.catalogMode = "ok";
    const third = await service.getCatalog();
    assert.equal(third.source, "live");
    assert.equal(third.warning, undefined);
  } finally {
    await mock.close();
  }
});

test("bundled offline snapshot has real non-video models after update-snapshot runs", () => {
  if (BUNDLED_MODELS.length > 0) {
    assert.equal(
      BUNDLED_MODELS.some((m) => m.id.includes("video")),
      false,
    );
    const images = BUNDLED_MODELS.filter((m) => m.category === "image");
    assert.ok(images.length >= 1);
    for (const img of images) {
      assert.equal(
        img.endpoints.some((e) => e.includes("/v1/video")),
        false,
      );
      assert.ok((img.pricing.imagePerGeneration ?? 0) > 0);
    }
    const defaultImg = pickDefaultImageModel(BUNDLED_MODELS);
    assert.equal(defaultImg.id, "gpt-image-2.5-sunburst");
  }
});
