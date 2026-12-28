import { requireScopedResource } from "../../../../../../lib/scoped-route";
import { TaskRuns } from "../../../../../../ui/catalog";

export default async function TaskPage({
  params,
}: {
  params: Promise<{ slug: string; projectId: string; taskId: string }>;
}) {
  const { slug, projectId, taskId } = await params;
  await requireScopedResource(slug, `/projects/${projectId}/tasks/${taskId}`, [projectId, taskId]);
  return <TaskRuns key={`${slug}:${projectId}:${taskId}`} slug={slug} projectId={projectId} taskId={taskId} />;
}
