import { SITE } from "../site";

export const NAV = [
  { href: "/#pipeline", label: "How it works" },
  { href: "/#features", label: "What you get" },
  { href: "/pricing.html", label: "Pricing" },
  { href: "/learn/", label: "Learn" },
];

export const LANGUAGES = [
  { href: "/c-code-analyzer.html", label: "C" },
  { href: "/cpp-code-analyzer.html", label: "C++" },
  { href: "/python-code-analyzer.html", label: "Python" },
  { href: "/java-code-analyzer.html", label: "Java" },
  { href: "/typescript-code-analyzer.html", label: "TypeScript" },
  { href: "/javascript-code-analyzer.html", label: "JavaScript" },
  { href: "/csharp-code-analyzer.html", label: "C#" },
  { href: "/go-code-analyzer.html", label: "Go" },
  { href: "/php-code-analyzer.html", label: "PHP" },
];

export const FOOTER_COLUMNS: { title: string; links: { href: string; label: string; external?: boolean }[] }[] = [
  {
    title: "Product",
    links: [
      { href: "/#analyze", label: "Analyze a repo" },
      { href: "/#pipeline", label: "How it works" },
      { href: "/#features", label: "What you get" },
      { href: "/pricing.html", label: "Pricing" },
    ],
  },
  {
    title: "Tools",
    links: [
      { href: "/c-code-analyzer.html", label: "C analyzer" },
      { href: "/cpp-code-analyzer.html", label: "C++ analyzer" },
      { href: "/python-code-analyzer.html", label: "Python analyzer" },
      { href: "/java-code-analyzer.html", label: "Java analyzer" },
      { href: "/typescript-code-analyzer.html", label: "TypeScript analyzer" },
      { href: "/javascript-code-analyzer.html", label: "JavaScript analyzer" },
      { href: "/csharp-code-analyzer.html", label: "C# analyzer" },
      { href: "/go-code-analyzer.html", label: "Go analyzer" },
      { href: "/php-code-analyzer.html", label: "PHP analyzer" },
    ],
  },
  {
    title: "Resources",
    links: [
      { href: "/learn/", label: "Browse all articles" },
      { href: "/rules/", label: "Rule reference" },
      { href: "/learn/what-is-static-analysis.html", label: "What is static analysis?" },
      { href: "/learn/cyclomatic-complexity-explained.html", label: "Cyclomatic complexity" },
      { href: "/learn/reading-a-code-health-score.html", label: "Reading a health score" },
    ],
  },
  {
    title: "Legal",
    links: [
      { href: "/about.html", label: "About" },
      { href: "/privacy.html", label: "Privacy Policy" },
      { href: "/terms.html", label: "Terms of Use" },
      { href: "/refund.html", label: "Cancellation and Refunds" },
    ],
  },
  {
    title: "Contact",
    links: [
      { href: "/contact.html", label: "Contact page" },
      { href: `mailto:${SITE.contactEmail}`, label: SITE.contactEmail },
    ],
  },
  {
    title: "Follow",
    links: [
      {
        href: "https://www.instagram.com/reposight?igsi=OW96ZzdxeDR2N3Y4&utm_source=ig_contact_invite",
        label: "Instagram",
        external: true,
      },
      { href: "https://www.linkedin.com/company/reposight/", label: "LinkedIn", external: true },
    ],
  },
];
