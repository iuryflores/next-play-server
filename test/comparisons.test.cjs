const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { getConnectionToken } = require("@nestjs/mongoose");
const database = "np_comparisons_" + randomUUID().replaceAll("-", "");
process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/" + database;
process.env.NODE_ENV = "test";
process.env.CLIENT_ORIGIN = "http://localhost:5174";
process.env.ALLOW_REGISTRATION = "true";
process.env.EMAIL_VERIFICATION_REQUIRED = "false";
process.env.SWAGGER_ENABLED = "true";
const { createApp } = require("../dist/bootstrap");
const { CatalogService } = require("../dist/catalog/catalog.module");

test("comparação individual não abre perfis, sobrevive a reenvio e termina com a amizade", async (t) => {
  const app = await createApp();
  await app.listen(0, "127.0.0.1");
  const db = app.get(getConnectionToken()),
    base = await app.getUrl();
  t.after(async () => {
    try {
      assert.match(database, /^np_comparisons_[a-f0-9]{32}$/);
      assert.equal(db.name, database);
      await db.dropDatabase();
    } finally {
      await app.close();
    }
  });
  const call = (user, path, method = "GET", body, origin = process.env.CLIENT_ORIGIN) =>
    fetch(base + "/api" + path, {
      method,
      headers: {
        origin,
        ...(user ? { cookie: user.cookie } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const get = async (user, path) => {
    const r = await call(user, path);
    assert.equal(r.status, 200);
    return r.json();
  };
  async function register(name) {
    const r = await call(null, "/auth/register", "POST", {
      email: name + "@example.test",
      password: "Long-test-password-123!",
    });
    assert.equal(r.status, 201);
    return { id: (await r.json()).user.id, cookie: r.headers.get("set-cookie").split(";")[0] };
  }
  const a = await register("alpha"),
    b = await register("bravo"),
    c = await register("charlie");
  const path = "/social/comparisons";
  const change = async (user, id, action) =>
    (await call(user, path + "/" + id + "/" + action, "POST")).status;
  const state = async (user) => (await get(user, path))[0];
  const notices = async (user) =>
    (await get(user, "/notifications")).items.filter((n) => n.kind === "comparison-request");
  const profile = "/social/profiles/" + b.id;
  const compare = () => call(a, profile + "/compare");
  const group = () =>
    call(a, "/social/recommendations", "POST", { kind: "movie", friends: [b.id], unseen: true });
  const connect = async () => {
    assert.equal((await call(a, "/friends/requests", "POST", { code: b.id })).status, 204);
    const link = (await get(b, "/friends")).connections[0];
    assert.equal(await change(a, b.id, "request"), 404);
    assert.equal((await call(b, "/friends/" + link.id + "/accept", "POST")).status, 204);
    return link.id;
  };
  const link = await connect();
  assert.equal((await state(a)).reason, "disabled");
  for (const u of [a, b])
    assert.equal(
      (
        await call(u, "/social/settings", "PATCH", {
          profileVisibility: "private",
          shareComparison: false,
        })
      ).status,
      200,
    );
  assert.equal((await state(a)).reason, "private");
  assert.equal(
    (await call(a, path + "/" + b.id + "/request", "POST", undefined, "https://invalid.example"))
      .status,
    403,
  );
  assert.equal(await change(a, c.id, "request"), 404);
  assert.equal(await change(a, b.id, "request"), 204);
  assert.equal(await change(a, b.id, "request"), 204);
  assert.equal(await change(b, a.id, "request"), 409);
  assert.equal((await state(a)).reason, "sent");
  assert.equal((await state(b)).reason, "received");
  const list = await notices(b);
  assert.equal(list.length, 1);
  const req = list[0].comparisonRequest;
  assert.equal(req.status, "pending");
  assert.equal(req.id, (await state(b)).requestId);
  assert.equal(await change(a, req.id, "accept"), 404);
  assert.equal(await change(c, req.id, "accept"), 404);
  assert.equal((await group()).status, 403);
  assert.equal(await change(b, req.id, "decline"), 204);
  assert.equal(await change(b, req.id, "accept"), 404);
  assert.equal((await notices(b))[0].comparisonRequest.status, "closed");
  assert.equal((await state(a)).reason, "cooldown");
  assert.equal(await change(a, b.id, "request"), 409);
  assert.equal(await change(b, a.id, "request"), 204);
  const next = (await state(a)).requestId;
  assert.equal(await change(a, next, "accept"), 204);
  assert.equal((await notices(a))[0].comparisonRequest.status, "accepted");
  assert.equal((await state(b)).reason, "individual");
  assert.equal((await compare()).status, 200);
  assert.equal((await call(b, "/social/profiles/" + a.id + "/compare")).status, 200);
  assert.equal((await call(a, profile)).status, 404);
  assert.equal((await get(b, "/social/settings")).shareComparison, false);
  assert.equal((await get(b, "/social/settings")).profileVisibility, "private");
  // O filtro de vistos não pode servir para descobrir o histórico de um perfil privado.
  await call(b, "/library", "POST", {
    title: "Privado",
    kind: "movie",
    status: "completed",
    stars: 5,
    completedOn: "2020-01-01",
  });
  app.get(CatalogService).browse = async () => ({
    results: [{ catalogId: "tmdb:movie:1", title: "Privado" }],
  });
  assert.equal((await (await group()).json()).results.length, 1);
  assert.equal(await change(b, next, "revoke"), 204);
  assert.equal((await group()).status, 403);
  assert.notEqual((await compare()).status, 200);
  assert.equal(await change(b, a.id, "request"), 204);
  const pending = (await state(b)).requestId;
  assert.equal(await change(b, pending, "cancel"), 204);
  assert.equal(await change(a, pending, "accept"), 404);
  assert.equal(await change(a, b.id, "request"), 204);
  const last = (await state(b)).requestId;
  assert.equal(await change(b, last, "accept"), 204);
  assert.equal((await call(a, "/friends/" + link, "DELETE")).status, 204);
  assert.equal((await compare()).status, 404);
  assert.deepEqual(await get(a, path), []);
  assert.ok(
    (await notices(b)).every(
      (n) => n.comparisonRequest.status === "closed" && !n.comparisonRequest.name,
    ),
  );
  await connect();
  assert.equal((await state(a)).eligible, false);
  assert.equal(await change(b, last, "accept"), 404);
  const spec = await get(a, "/docs-json");
  assert.ok(
    spec.components.schemas.NotificationDto.properties.kind.enum.includes("comparison-request"),
  );
  assert.ok(spec.paths["/api/social/comparisons/{id}/{action}"].post);
});
