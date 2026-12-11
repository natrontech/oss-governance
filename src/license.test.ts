import { expect, test, vi } from "vitest";
import { fetchLicense, matchesLicense, renderLicense } from "./license.ts";

const license = {
  licenseText: '# Example License\n\nCopyright <year> <owner>\n\nYou may use it "as is" - at your own risk.\n',
  standardLicenseTemplate:
    '<<beginOptional>># Example License\n\n<<endOptional>><<var;name="copyright";original="Copyright <year> <owner>  ";match=".{0,5000}">>\n\nYou may use it "as is" - at your own risk.',
};

test("a text matches its license whatever its copyright, optional parts, whitespace, quotes, dashes and Markdown say", () => {
  expect(matchesLicense("Copyright 2019 Someone Else\nYou may  use it “as is”\n— at your own\nrisk.", license)).toBe(
    true,
  );
  expect(
    matchesLicense(
      "## Example License\n\n---\n\nCopyright 2019 Someone\n\nYou may use it 'as is' -- at your own risk.",
      license,
    ),
  ).toBe(true);
  expect(matchesLicense("Copyright 2019 Someone\n\nYou may use it as you like.", license)).toBe(false);
});

test("a copyright notice in front of a license without one is ignored", () => {
  const apache = { licenseText: "", standardLicenseTemplate: "Apache License\n\nTerms and conditions." };
  expect(
    matchesLicense("Copyright 2019 A Company\n(c) 2020 Another\n\nApache License\nTerms and conditions.", apache),
  ).toBe(true);
  expect(matchesLicense("Commercial use is prohibited.\n\nApache License\nTerms and conditions.", apache)).toBe(false);
});

test("a variable does not hide pages of other terms", () => {
  expect(
    matchesLicense(
      `Copyright 2019 Someone\n${"No commercial use. ".repeat(100)}\nYou may use it "as is" - at your own risk.`,
      license,
    ),
  ).toBe(false);
});

test("a text that differs only at its end does not backtrack through the whitespace around every bullet", () => {
  const item = "This item is longer than the bullet.";
  const text = Array.from({ length: 40 }, (_, index) => `${index}. ${item}\n`).join("");
  const many = {
    licenseText: `${text}End.`,
    standardLicenseTemplate: `${Array.from({ length: 40 }, (_, index) => `<<var;name="bullet";original="${index}.";match=".{0,20}">> ${item}\n`).join("")}End.`,
  };
  expect(matchesLicense(`${text}End.`, many)).toBe(true);
  expect(matchesLicense(`${text}Other.`, many)).toBe(false);
});

test("only the copyright line is filled in, so the rendered license still matches its template", () => {
  const rendered = renderLicense(license, "Natron Tech AG");
  expect(rendered).toContain(`Copyright ${new Date().getFullYear()} Natron Tech AG`);
  expect(matchesLicense(rendered, license)).toBe(true);
  expect(renderLicense({ ...license, standardLicenseTemplate: "Copyright <year> <owner>" }, "Natron Tech AG")).toBe(
    license.licenseText,
  );
});

test("a copyright variable without the word Copyright does not repeat it", () => {
  const apache = {
    licenseText: "Copyright [yyyy] [name of copyright owner]",
    standardLicenseTemplate:
      'Copyright <<var;name="copyright";original="[yyyy] [name of copyright owner]";match=".+">>',
  };
  expect(renderLicense(apache, "Natron Tech AG")).toBe(`Copyright ${new Date().getFullYear()} Natron Tech AG`);
});

test("a failed request is retried by the next repository of the license", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(license));
  vi.stubGlobal("fetch", fetch);
  await expect(fetchLicense("Example")).rejects.toThrow("503");
  await expect(fetchLicense("Example")).resolves.toEqual(license);
  vi.unstubAllGlobals();
});
