/**
 * W50 回归：多路径单元的 writeScope（数组）在计划 revision 里必须逐项展开。
 *
 * 旧实现把 node.writeScope 整体 String() 成一个逗号串再包成单元素数组，
 * 路径一多（joined > 512 字符）就触发 RevisionError: plan.units[i].writeScope 单项超过 512 字符，
 * 表现为 cluster_run「启动失败」且工具输出校验不通过。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { baseRequest, makeEngine, withTempDir } from "./fake-runner.mjs";

const paths = Array.from({ length: 18 }, (_, i) => `dsh-plugin/docs/very-long-directory/segment-${i}/file-with-a-descriptive-name-${i}.md`);
assert.ok(paths.join(",").length > 512, "夹具必须超过 512 字符");

test("多路径 writeScope（joined > 512）启动成功，revision 逐项展开", async () => {
  const tmp = withTempDir();
  try {
    const { engine } = makeEngine(tmp.dir, null);
    const result = await engine.startCampaign(baseRequest({
      stage: "S2",
      plan: {
        units: [{ title: "多路径", prompt: "写多路径", writeScope: paths }],
        verify: false,
      },
      taskSpec: { risk: "r1", writeMode: "partitioned", coupling: "independent", uncertainty: "low", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    }));
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const campaign = result.campaign;
    assert.match(campaign.planRevision, /^pr_/);
    // 逐项展开后的 workspaceBindings 覆盖每个路径，而不是一个逗号串。
    assert.equal(campaign.workspaceBindings.paths.includes(paths.join(",")), false);
    assert.ok(campaign.workspaceBindings.paths.includes(paths[0]));
    assert.ok(campaign.workspaceBindings.paths.includes(paths[paths.length - 1]));
  } finally {
    tmp.cleanup();
  }
});
