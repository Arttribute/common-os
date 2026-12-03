import { execFileSync } from "node:child_process";
import { computerWorkload } from "./computer-workloads.js";

jest.mock("@kubernetes/client-node", () => ({}));
jest.mock("./cloud-init.js", () => ({}));

describe("bounded computer workloads", () => {
  test("hashes user input as data without running a shell", () => {
    const input = '$(exit 3); `exit 2`';
    const work = computerWorkload({ operation: "sha256", input });
    expect(work?.command.at(-1)).toBe(input);
    expect(execFileSync(work!.command[0], work!.command.slice(1), { encoding: "utf8" }))
      .toMatch(/^[a-f0-9]{64}$/);
  });

  test("uses a fixed statistics task and rejects invalid workloads", () => {
    const work = computerWorkload({ operation: "statistics", input: [3, 4, 5] });
    expect(JSON.parse(execFileSync(work!.command[0], work!.command.slice(1), { encoding: "utf8" })))
      .toEqual({ count: 3, minimum: 3, maximum: 5, mean: 4 });
    expect(computerWorkload({ operation: "statistics", input: [4, "5"] })).toBeNull();
    expect(computerWorkload({ operation: "shell", input: "hello" })).toBeNull();
  });
});

