export type License = { licenseText: string; standardLicenseTemplate: string };

const VAR = /<<var;name="(.*?)";original="(.*?)";match="(.*?)">>/g;
const TAG = new RegExp(`${VAR.source}|<<beginOptional>>|<<endOptional>>`, "g");

// Every repository of a license shares one request
const cache = new Map<string, Promise<License>>();

export function fetchLicense(id: string): Promise<License> {
  let license = cache.get(id);
  if (!license) {
    license = fetch(`https://spdx.org/licenses/${encodeURIComponent(id)}.json`).then((response) => {
      if (!response.ok) {
        throw new Error(`failed to fetch ${id} from the SPDX license list: ${response.status}`);
      }
      return response.json() as Promise<License>;
    });

    // A failed request is not kept, so the next repository of the license tries again
    license.catch(() => cache.delete(id));
    cache.set(id, license);
  }
  return license;
}

// Applies the equivalences of the SPDX matching guidelines that a template does not express itself, and ignores Markdown headings, list markers and escapes
// Whitespace is dropped altogether, since optional whitespace around the many variables of a template backtracks exponentially when a text does not match
function normalize(text: string): string {
  return text
    .replace(/^[ \t]*(#+|[-*+])[ \t]/gm, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/^[ \t]*([-=*_~])\1{2,}[ \t]*$/gm, "")
    .replace(/["'`‘’‚‛“”„‟«»]/g, "'")
    .replace(/[‐‑‒–—―−-]+/g, "-")
    .replace(/©/g, "(c)")
    .replace(/https:\/\//gi, "http://")
    .replace(/\s+/g, "");
}

export function matchesLicense(text: string, license: License): boolean {
  // A copyright notice in front of the license text is not part of the license
  return (
    matchesTemplate(text, license) || matchesTemplate(text.replace(/^(\s*(copyright|\(c\)|©)[^\n]*\n)+/i, ""), license)
  );
}

// How much longer than the SPDX text a text may be, enough for a long copyright notice but not for pages of added terms
const SLACK = 1000;

function matchesTemplate(text: string, license: License): boolean {
  // Variables like the copyright notice match thousands of characters, so without a limit they could hide another license in front of the configured one
  const normalized = normalize(text);
  if (normalized.length > normalize(license.licenseText).length + SLACK) {
    return false;
  }

  // Turn the template into a regex that matches every text of the license, whatever its variable parts say
  const template = license.standardLicenseTemplate;
  let source = "";
  let last = 0;
  for (const tag of template.matchAll(TAG)) {
    source += RegExp.escape(normalize(template.slice(last, tag.index)));
    if (tag[0] === "<<beginOptional>>") {
      source += "(?:";
    } else if (tag[0] === "<<endOptional>>") {
      source += ")?";
    } else {
      // The pattern of a variable may expect whitespace, a length that counts it or a run of dashes, which the normalized text no longer has
      const pattern = tag[3]
        .replace(/(\[ \\t\\r\\n\\f\]|\\s| )(\{\d*,?\d*\}|[?*+])?/g, "")
        .replace(/\.\{\d+,(\d+)\}/g, ".{0,$1}")
        .replace(/-{2,}/g, "-");
      source += `(?:${pattern})`;
    }
    last = tag.index + tag[0].length;
  }
  source += RegExp.escape(normalize(template.slice(last)));
  return new RegExp(`^${source}$`, "i").test(normalized);
}

// Fills the copyright notice of a license that has one, other placeholders are left as they are
export function renderLicense(license: License, holder: string): string {
  const copyright = [...license.standardLicenseTemplate.matchAll(VAR)].find((tag) => tag[1] === "copyright");
  if (!copyright) {
    return license.licenseText;
  }
  // Some templates keep the word Copyright outside of the variable
  const original = copyright[2].trim();
  const notice = `${new Date().getFullYear()} ${holder}`;
  return license.licenseText.replace(original, /^copyright/i.test(original) ? `Copyright ${notice}` : notice);
}
