/**
 * A module whose exports are named as indices, `10` and `9`, which its namespace lists by their
 * code units, `10` first, and which `JSON.parse` puts in their order as indices, `9` first: data
 * that the Worker host writes as JSON, which JSON writes again with its keys in another order, in
 * as many characters.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
const ten = 10;
const nine = 9;

export { nine as "9", ten as "10" };
