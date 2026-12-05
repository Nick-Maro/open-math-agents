import DocPage from "@/components/DocPage";
import { readDoc } from "@/lib/md";

// The terms of use: content/legal/terms.md, once a maintainer adds reviewed text (lib/md.ts bundles content/**/*.md at
// build time). Until then there is no such document: DocPage answers 404 (notFound), app/sitemap.ts leaves the page out,
// and nothing links here.
export function generateMetadata() {
  const d = readDoc("legal", "terms");
  return d ? { title: d.title, description: d.summary } : {};
}
export default function Terms() { return <DocPage section="legal" slug="terms" back={["/", "Left to Solve"]} />; }
