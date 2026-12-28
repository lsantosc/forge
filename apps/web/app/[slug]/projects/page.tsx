import { requireScopedResource } from "../../../lib/scoped-route";
import { Projects } from "../../../ui/catalog";

export default async function ProjectsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  await requireScopedResource(slug, "/projects?limit=1");
  return <Projects key={slug} slug={slug} />;
}
