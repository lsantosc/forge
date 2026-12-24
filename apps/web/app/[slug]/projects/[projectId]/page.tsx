import { requireScopedResource } from "../../../../lib/scoped-route";
import { ProjectTasks } from "../../../../ui/catalog";

export default async function ProjectPage({
  params,
}: {
  params: Promise<{ slug: string; projectId: string }>;
}) {
  const { slug, projectId } = await params;
  await requireScopedResource(slug, `/projects/${projectId}`, [projectId]);
  return <ProjectTasks key={`${slug}:${projectId}`} slug={slug} projectId={projectId} />;
}
