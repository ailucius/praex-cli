import { describe, expect, test } from "bun:test"
import { autoExecFileGuard, isAutoExecFile, matchAutoExecFile } from "../../src/permission/auto-exec-file"

describe("permission.auto-exec-file", () => {
  test.each([
    // Shell init files
    [".bashrc", "shell"],
    ["/home/user/.bashrc", "shell"],
    [".bash_profile", "shell"],
    [".bash_login", "shell"],
    [".zshrc", "shell"],
    [".zprofile", "shell"],
    [".zshenv", "shell"],
    [".profile", "shell"],
    [".kshrc", "shell"],
    ["config.fish", "shell"],
    ["/home/user/.config/fish/config.fish", "shell"],
    // Git config & hooks
    [".git/config", "git"],
    ["/repo/.git/config", "git"],
    [".git/hooks/pre-commit", "git"],
    ["/repo/.git/hooks/post-checkout", "git"],
    [".gitconfig", "git"],
    ["/home/user/.gitconfig", "git"],
    // Package manager / build hook configs
    [".npmrc", "package"],
    [".yarnrc", "package"],
    [".yarnrc.yml", "package"],
    [".pypirc", "package"],
    [".cargo/config.toml", "package"],
    ["/home/user/.cargo/config.toml", "package"],
    [".pre-commit-config.yaml", "hook"],
    [".husky/pre-commit", "hook"],
    [".husky/pre-push", "hook"],
    [".vscode/tasks.json", "editor"],
    [".vscode/settings.json", "editor"],
  ] as const)("matches auto-executed config file: %s (%s)", (filePath, category) => {
    const match = matchAutoExecFile(filePath)
    expect(match).toBeDefined()
    expect(match?.category).toBe(category)
    expect(match?.reason).toContain(filePath)
    expect(match?.reason).not.toContain("—")
    expect(match?.reason).not.toContain("–")
    expect(isAutoExecFile(filePath)).toBe(true)
    expect(autoExecFileGuard([filePath])).toBe(match?.reason)
  })

  test("matching is case-insensitive and supports Windows separators", () => {
    expect(isAutoExecFile("C:\\repo\\.GIT\\hooks\\pre-commit")).toBe(true)
    expect(isAutoExecFile("C:\\repo\\.VSCODE\\tasks.json")).toBe(true)
    expect(isAutoExecFile("C:\\repo\\.CARGO\\config.toml")).toBe(true)
    expect(isAutoExecFile("C:\\Users\\dev\\.BASHRC")).toBe(true)
  })

  test.each([
    "src/index.ts",
    "package.json",
    "Makefile",
    ".gitignore",
    ".gitattributes",
    "README.md",
    "Cargo.toml",
    "docs/config.toml",
    "my.bashrc.txt",
    ".husky.md",
    ".vscode/extensions.json",
    ".vscode/launch.json",
    "notes/.gitconfig.bak",
    "docs/.git/config.md",
    ".git/hooks",
    ".husky",
  ])("does not match ordinary source or project file: %s", (filePath) => {
    expect(matchAutoExecFile(filePath)).toBeUndefined()
    expect(isAutoExecFile(filePath)).toBe(false)
    expect(autoExecFileGuard([filePath])).toBeUndefined()
  })

  test("autoExecFileGuard scans multiple paths and returns the first guarded match", () => {
    const reason = autoExecFileGuard(["src/index.ts", "package.json", ".npmrc", ".bashrc"])
    expect(reason).toContain(".npmrc")
    expect(autoExecFileGuard(["src/index.ts", "package.json", "Makefile"])).toBeUndefined()
  })
})
