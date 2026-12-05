import DocPage from "@/components/DocPage";
import { readDoc } from "@/lib/md";

// The privacy notice: content/legal/privacy.md, once a maintainer adds reviewed text (lib/md.ts bundles content/**/*.md
// at build time). Until then there is no such document: DocPage answers 404 (notFound), app/sitemap.ts leaves the page
// out, and nothing links here. What the site and the repository publish is inventoried in docs/privacy-inventory.md.
export function generateMetadata() {
  const d = readDoc("legal", "privacy");
  return d ? { title: d.title, description: d.summary } : {};
}
export default function Privacy() { return <DocPage section="legal" slug="privacy" back={["/", "Left to Solve"]} />; }
