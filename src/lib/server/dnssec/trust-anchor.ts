/**
 * The root zone's trust anchors, as IANA publishes them
 * (https://data.iana.org/root-anchors/root-anchors.xml). KSK-2017 signs the
 * root today; KSK-2024 is published for the coming rollover. A key that IANA
 * withdraws (validUntil) is removed here in the same release.
 */
export interface TrustAnchor {
  keyTag: number;
  algorithm: number;
  digestType: number;
  digest: Buffer;
}

export const ROOT_TRUST_ANCHORS: TrustAnchor[] = [
  {
    // KSK-2017, valid from 2017-02-02
    keyTag: 20326,
    algorithm: 8,
    digestType: 2,
    digest: Buffer.from("E06D44B80B8F1D39A95C0B0D7C65D08458E880409BBC683457104237C7F8EC8D", "hex"),
  },
  {
    // KSK-2024, valid from 2024-07-18
    keyTag: 38696,
    algorithm: 8,
    digestType: 2,
    digest: Buffer.from("683D2D0ACB8C9B712A1948B27F741219298D0A450D612C483AF444A4C0FB2B16", "hex"),
  },
];
