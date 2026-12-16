// User intent: tell search engines what a page is (site name, breadcrumbs) in the form they read.
export default function JsonLd({ data }: { data: object }) {
  // "<" is written as its JSON code point so a task title or model name can never close the script tag.
  const json = JSON.stringify(data).replace(/</g, String.fromCharCode(92) + "u003c");
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: json }} />;
}
