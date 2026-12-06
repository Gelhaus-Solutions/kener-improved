import { describe, expect, it } from "vitest";
import { csvCell, toCsv } from "./csv.js";

describe("csvCell", () => {
  it("leaves plain text alone", () => {
    expect(csvCell("ada@example.com")).toBe("ada@example.com");
    expect(csvCell(12)).toBe("12");
  });

  it("writes nothing for null and undefined", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
  });

  it("quotes a cell with a comma, a quote or a line break", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("a\nb")).toBe('"a\nb"');
  });

  it("defuses a cell a spreadsheet would run as a formula", () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe('"\'=HYPERLINK(""http://evil"")"');
    expect(csvCell("+1+1")).toBe("'+1+1");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\tcmd")).toBe("'\tcmd");
  });

  it("writes a date as an ISO instant", () => {
    expect(csvCell(new Date("2026-12-06T10:00:00Z"))).toBe("2026-12-06T10:00:00.000Z");
  });
});

describe("toCsv", () => {
  it("writes a header and CRLF-separated rows with a trailing newline", () => {
    expect(
      toCsv(
        ["a", "b"],
        [
          [1, "x,y"],
          [2, ""],
        ],
      ),
    ).toBe('a,b\r\n1,"x,y"\r\n2,\r\n');
  });
});
