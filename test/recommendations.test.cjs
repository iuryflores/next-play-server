const { test } = require("node:test");
const assert = require("node:assert/strict");
const { taste, rankPicks } = require("../dist/social/recommendations");
const work = (title, genre, fields = {}) => ({
  title,
  catalogId: title,
  genres: [genre],
  ...fields,
});
const signal = (name, stars, fields = {}) =>
  work(name, name, { _id: name, stars, status: "completed", ...fields });

test("favoritos, notas, conclusão e rejeição alteram a ordem sem repetir o histórico", () => {
  const p = taste(
    [
      signal("Drama", 1),
      signal("Ação", 5),
      signal("Comédia", undefined),
      signal("RPG", undefined, { status: "planned" }),
      signal("Terror", 5, { archived: true }),
    ],
    new Set(["RPG"]),
  );
  const titles = ["Drama", "Terror", "Comédia", "RPG", "Acao"].map((g) => work(g + "2", g));
  const results = rankPicks(
    [...titles, signal("Ação"), work("futuro", "Drama", { releaseDate: "2999-01-01" })],
    [p],
    true,
  );
  assert.deepEqual(
    results.map((r) => r.title.title),
    ["RPG2", "Acao2", "Comédia2", "Terror2", "Drama2"],
  );
  assert.deepEqual(results[1].matches, ["Acao"]);
  assert.deepEqual(results[4].matches, []);
});

test("a escolha em grupo equilibra os perfis e exclui o que só um amigo concluiu", () => {
  const a = taste([signal("A", 5), signal("B", 4)], new Set());
  const b = taste([signal("A", 1), signal("B", 4), signal("C", 5)], new Set());
  const titles = [work("1", "A"), work("2", "B"), signal("C")];
  assert.equal(rankPicks(titles, [a], true)[0].title.title, "1");
  assert.deepEqual(
    rankPicks(titles, [a, b], true).map((r) => r.title.title),
    ["2", "1"],
  );
  assert.equal(rankPicks(titles, [b, a], false).length, 3);
});
