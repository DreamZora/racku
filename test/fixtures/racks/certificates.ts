/**
 * The certificates of the switches in the tests, each for `127.0.0.1` unless its name says
 * otherwise. They were made once, in `test/fixtures/certs/`, so that no test needs `openssl`, by
 * OpenSSL 3.5 with this script. The keys of its two authorities are gone.
 *
 *     key="-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -keyout"
 *     long="-not_before 20260101000000Z -not_after 21260101000000Z"
 *     here="-addext subjectAltName=IP:127.0.0.1"
 *     for ca in ca strange-ca; do
 *       openssl req -x509 $key $ca.key -out racks-$ca.crt -subj "/CN=racks $ca" $long
 *     done
 *     by() {
 *       openssl req -x509 -CA racks-$1.crt -CAkey $1.key -addext basicConstraints=CA:FALSE \
 *         -out racks-$2.crt -subj "/CN=racks $2" "${@:3}"
 *     }
 *     for name in one two three; do by ca $name $key racks-$name.key $here $long; done
 *     one="-key racks-one.key"
 *     by ca elsewhere $one -addext subjectAltName=DNS:warehouse.example $long
 *     by ca expired $one $here -not_before 20260101000000Z -not_after 20260201000000Z
 *     by ca early $one $here -not_before 21260101000000Z -not_after 21270101000000Z
 *     by strange-ca strange $one $here $long
 *     openssl req -x509 $one -out racks-own.crt -subj "/CN=racks own" $here $long
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { join } from "node:path";
import { FIXTURES } from "../app.ts";

/** A certificate of a switch: what has signed it, and what is wrong with it, if anything is. */
export type Certificate =
  | "one"
  | "two"
  | "three"
  /** Names another host. */
  | "elsewhere"
  /** Ended in February 2026. */
  | "expired"
  /** Begins in 2126. */
  | "early"
  /** Signed by the other authority. */
  | "strange"
  /** Signed itself. */
  | "own";

/** The keys that only one certificate has. The others share that of the first. */
const KEYS: readonly Certificate[] = ["two", "three"];

/** The path of a certificate's file, or of an authority's. */
export const fileOf = (name: Certificate | "ca" | "strange-ca") =>
  join(FIXTURES, "certs", `racks-${name}.crt`);

/** The paths of a certificate and its key, for the `tls` of a switch. */
export const tlsOf = (name: Certificate) => ({
  cert: fileOf(name),
  key: join(FIXTURES, "certs", `racks-${KEYS.includes(name) ? name : "one"}.key`),
});

/** A certificate and its key themselves, for a program that speaks TLS. */
export async function pemOf(name: Certificate): Promise<{ cert: string; key: string }> {
  const { cert, key } = tlsOf(name);
  return { cert: await Bun.file(cert).text(), key: await Bun.file(key).text() };
}
