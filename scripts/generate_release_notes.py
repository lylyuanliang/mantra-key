#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
密诀 MantraKey - GitHub Release 发版日志与安全指纹生成器
参考 weekly-mountain 实践，自动提取版本信息、产物规格、SHA-256 哈希表，生成精美格式的 release_notes.md。
"""

import os
import sys
import json
import hashlib
import argparse
import subprocess

# 确保控制台字符集为 UTF-8，防止在 Windows CI/CD Runner 上打印中文字符报 UnicodeEncodeError
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

def get_file_sha256(filepath):
    sha = hashlib.sha256()
    with open(filepath, "rb") as f:
        while chunk := f.read(65536):
            sha.update(chunk)
    return sha.hexdigest().lower()

def format_size(bytes_size):
    if bytes_size >= 1024 * 1024:
        return f"{bytes_size / (1024 * 1024):.2f} MB"
    elif bytes_size >= 1024:
        return f"{bytes_size / 1024:.1f} KB"
    return f"{bytes_size} B"

def extract_changelog(tag, version_json_path="public/version.json"):
    """
    智能提取版本更新日志：
    1. 优先读取 public/version.json (若版本匹配且包含非模板更新内容)；
    2. 自动从 Git 提取上一 Tag 到当前 Tag 之间的提交记录作为增量动态日志；
    3. 杜绝多次发版日志一模一样、内容陈旧的问题。
    """
    candidates = [
        version_json_path,
        "public/version.json",
        "releases/version.json",
        os.path.join(os.path.dirname(__file__), "..", "public", "version.json"),
        os.path.join(os.path.dirname(__file__), "..", "releases", "version.json"),
    ]

    version_info = {}
    for p in candidates:
        if p and os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if data:
                        version_info = data
                        if data.get("versionTag") == tag or (tag and tag.lstrip("v") == data.get("version")):
                            break
            except Exception as e:
                print(f"Warning: failed to read {p}: {e}")

    json_changelog = version_info.get("changelog", "").strip()
    is_initial_template = "1. 达成 Google Chrome Web Store MV3" in json_changelog
    has_valid_json_changelog = bool(json_changelog and not is_initial_template)

    # 从 Git Commit 历史动态提取增量日志
    git_commits = []
    try:
        tags_raw = subprocess.check_output(
            ["git", "tag", "--sort=-creatordate"],
            stderr=subprocess.DEVNULL
        ).decode("utf-8", errors="ignore").strip().splitlines()

        prev_tag = None
        for t in tags_raw:
            t = t.strip()
            if t and t != tag:
                prev_tag = t
                break

        if prev_tag:
            log_range = f"{prev_tag}..{tag}" if tag in tags_raw else f"{prev_tag}..HEAD"
            cmd = ["git", "log", log_range, "--no-merges", "--pretty=format:%s"]
        else:
            cmd = ["git", "log", "-n", "8", "--no-merges", "--pretty=format:%s"]

        raw_lines = subprocess.check_output(cmd, stderr=subprocess.DEVNULL).decode("utf-8", errors="ignore").strip().splitlines()

        for line in raw_lines:
            line = line.strip()
            if not line or "chore(release)" in line or line.startswith("Merge "):
                continue
            git_commits.append(line)
    except Exception as e:
        print(f"Notice: git log changelog extraction skipped: {e}")

    if has_valid_json_changelog:
        result = json_changelog
        if git_commits:
            result += "\n\n**相关提交变更：**\n" + "\n".join(f"- {c}" for c in git_commits[:10])
        return result, version_info
    elif git_commits:
        return "\n".join(f"{i+1}. {c}" for i, c in enumerate(git_commits[:15])), version_info
    else:
        return "1. 常规功能升级与系统稳定性优化；\n2. 全端交互体验升级与已知缺陷修复。", version_info

def generate_notes(artifacts_dir, output_path, tag="v0.1.0", version_json_path="public/version.json"):
    changelog, version_info = extract_changelog(tag, version_json_path)

    title = f"MantraKey {tag}"

    # 扫描产物并提取大小与 SHA256
    files_in_dir = os.listdir(artifacts_dir) if os.path.exists(artifacts_dir) else []

    # 查找对应四个标准产物（优先选择包含 tag 或版本号的文件，避免被 latest 覆盖）
    def pick_artifact(match_fn):
        candidates = [f for f in files_in_dir if match_fn(f)]
        if not candidates:
            return None
        # 优先匹配带有 tag/version 的，次选排除 latest 的
        for c in candidates:
            if tag in c or (tag.lstrip('v') in c and 'latest' not in c):
                return c
        non_latest = [c for c in candidates if 'latest' not in c]
        return non_latest[0] if non_latest else candidates[0]

    ext_file = pick_artifact(lambda f: "chrome-extension" in f and f.endswith(".zip"))
    desk_setup_file = pick_artifact(lambda f: "setup" in f.lower() and f.endswith(".exe"))
    desk_file = pick_artifact(lambda f: "desktop" in f and f.endswith(".zip"))
    apk_rel_file = pick_artifact(lambda f: f.endswith(".apk") and "release" in f)
    apk_dbg_file = pick_artifact(lambda f: f.endswith(".apk") and "debug" in f)

    artifacts_data = []

    def add_artifact_info(display_name, filename, desc):
        if not filename:
            return
        fp = os.path.join(artifacts_dir, filename)
        sz = os.path.getsize(fp) if os.path.exists(fp) else 0
        sha = get_file_sha256(fp) if os.path.exists(fp) else ""
        artifacts_data.append({
            "display": display_name,
            "filename": filename,
            "sizeText": format_size(sz),
            "sha256": sha,
            "desc": desc
        })

    add_artifact_info("🌐 **Chrome 浏览器扩展**", ext_file, "**Google Chrome / Edge**：符合 Web Store 规范，ZIP 根路径直含 manifest 与四规格 Icon，支持商店后台直接上传或解压测试。")
    add_artifact_info("💻 **Windows 安装器 (推荐)**", desk_setup_file, "**Windows 10/11 x64**：双击下一步静默安装桌面助手并自动注册 Chrome/Edge 无感自动更新通道，无需管理员权限。")
    add_artifact_info("📦 **Windows 绿色便携包**", desk_file, "**Windows 10/11 x64**：内置桌面密码派生引擎、Native 消息中继桩与注册脚本 `install_host.bat`。")
    add_artifact_info("📱 **Android 正式版**", apk_rel_file, "**日常推荐使用**：Zero-DCE 纯净精简构建，集成原生 Autofill 自动填充框架与系统级安全输入法。")
    add_artifact_info("🛠️ **Android 调试版**", apk_dbg_file, "**内测排障版**：集成移动端真机诊断中枢与悬浮反馈球，便于开发者快速反馈与问题追踪。")

    # 构建 Markdown 表格
    lines = [
        f"## 🔐 {title}",
        "",
        "> 💡 **确定性无状态密码管理器**：零存储物理派生、WebDAV 零知识端到端加密同步、动态域名智能泛匹配与全终端安全沙箱联动。",
        "",
        "### 📝 核心更新",
        changelog,
        "",
        "---",
        "",
        "### 📦 全端客户端安装包下载指引",
        "",
        "| 客户端形态 | 安装包文件名 | 文件大小 | 适用平台与场景指引 |",
        "| :--- | :--- | :--- | :--- |"
    ]

    for item in artifacts_data:
        lines.append(f"| {item['display']} | `{item['filename']}` | `{item['sizeText']}` | {item['desc']} |")

    lines.extend([
        "",
        "---",
        "",
        "### 🛡️ 安装包 SHA-256 安全完整性指纹",
        "> 💡 *所有发布文件均经过 SHA-256 原生哈希校验，杜绝第三方镜像篡改与传输损坏：*",
        "",
        "| 文件名 | SHA-256 安全散列值 (小写 64 位) |",
        "| :--- | :--- |"
    ])

    for item in artifacts_data:
        lines.append(f"| `{item['filename']}` | `{item['sha256']}` |")

    lines.extend([
        "",
        "---",
        "",
        "### 🚀 各端使用与部署指南",
        "- 🌐 **Chrome 商店与开发者加载**：下载扩展 ZIP 包后，在 Chrome 访问 `chrome://extensions/`，开启右上角“开发者模式”后将 ZIP 拖入或解压后点击“加载已解压的扩展程序”；亦可直接将本 ZIP 提交至 [Google Chrome Web Store 开发者控制台](https://chrome.google.com/webstore/devconsole/) 发布上线。",
        "- 💻 **Windows 桌面助手与无感更新**：推荐直接下载 `MantraKey-Setup-*.exe` 双击完成安装，安装器将自动配置原生自动更新通道（无需手动解压与运行脚本）；高级用户亦可解压 `.zip` 便携包后双击 `install_host.bat`。",
        "- 📱 **Android 端安装**：在 Android 设备上直接下载 `.apk` 文件安装（若系统提示“未知来源应用安装”，选择“允许来自此来源的应用安装”即可）。",
        ""
    ])

    notes_content = "\n".join(lines)
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with open(output_path, "w", encoding="utf-8") as f:
        f.write(notes_content)

    print(f"[ReleaseNotes] 成功生成发版说明: {output_path}")

    # GitHub Actions 输出
    github_output = os.environ.get("GITHUB_OUTPUT")
    if github_output and os.path.exists(github_output):
        with open(github_output, "a", encoding="utf-8") as f:
            f.write(f"title={title}\n")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Generate release notes for MantraKey")
    parser.add_argument("--artifacts-dir", default="releases", help="Directory containing release artifacts")
    parser.add_argument("--output", default="release_notes.md", help="Output release notes markdown file")
    parser.add_argument("--tag", default="v0.1.0", help="Release tag")
    parser.add_argument("--version-json", default="public/version.json", help="Path to version.json")
    args = parser.parse_args()

    generate_notes(args.artifacts_dir, args.output, args.tag, args.version_json)
