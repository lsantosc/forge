import { Worker, NativeConnection } from "@temporalio/worker";
import { Client, Connection } from "@temporalio/client";
import assert from "node:assert/strict";
const address = process.argv[2];
const native = await NativeConnection.connect({ address });
const connection = await Connection.connect({ address });
try {
  const taskQueue = "spike";
  const worker = await Worker.create({
    connection: native,
    taskQueue,
    workflowsPath: import.meta.dir + "/workflow.ts",
  });
  const client = new Client({ connection });
  const result = await worker.runUntil(
    client.workflow.execute("echo", {
      taskQueue,
      workflowId: crypto.randomUUID(),
      args: ["forge-17"],
    }),
  );
  assert.equal(result, "forge-17");
  console.log(Bun.version);
} finally {
  await connection.close();
  await native.close();
}
