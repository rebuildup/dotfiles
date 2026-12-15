-- SnippetEdit / snippet registration adapter (dotfiles#360).
--
-- script/snippet-sync.py is the SINGLE updater of
-- home/snippets/package.json and the vscode/ snippet files: it owns the
-- manifest lock (OS-level, kernel-released), the verified atomic write,
-- and the edit transaction boundary (register + create, rolled back
-- together on failure). This module only resolves the interpreter and
-- the script, invokes the normal command, and surfaces its result — it
-- contains no manifest write, lock, or rollback logic of its own.
--
-- Loaded via dofile() from init.lua; returns a table.

local M = {}

local uv = vim.uv or vim.loop

local function notify(msg, lvl)
	vim.notify("SnippetEdit: " .. msg, lvl or vim.log.levels.ERROR)
end

-- Resolve a working Python interpreter: SNIPPET_SYNC_PYTHON override,
-- then python3/python on PATH, then the Windows py launcher. Returns
-- {cmd, arg1?} or nil, reason — probed with --version so a broken
-- interpreter (e.g. the Windows Store alias) is refused up front.
local function find_python()
	local candidates = {}
	if vim.env.SNIPPET_SYNC_PYTHON and vim.env.SNIPPET_SYNC_PYTHON ~= "" then
		candidates[#candidates + 1] = { vim.env.SNIPPET_SYNC_PYTHON }
	end
	for _, name in ipairs({ "python3", "python", "py" }) do
		local p = vim.fn.exepath(name)
		if p ~= "" then
			candidates[#candidates + 1] = name == "py" and { p, "-3" } or { p }
		end
	end
	if #candidates == 0 then
		return nil, "no Python interpreter found (python3/python/py)"
	end
	if not vim.system then
		return nil, "vim.system unavailable (Neovim >= 0.10 required)"
	end
	for _, cand in ipairs(candidates) do
		local ok, res = pcall(function()
			return vim.system(cand, { text = true }):wait()
		end)
		if ok and res and res.code == 0 then
			return cand
		end
	end
	return nil, "no working Python interpreter (probed python3/python/py)"
end

-- Locate script/snippet-sync.py: SNIPPET_SYNC_SCRIPT override, then the
-- checkout that owns this module (resolved through symlinks), then the
-- production deployment checkout.
local function find_script()
	if vim.env.SNIPPET_SYNC_SCRIPT and vim.env.SNIPPET_SYNC_SCRIPT ~= "" then
		if vim.fn.filereadable(vim.env.SNIPPET_SYNC_SCRIPT) == 1 then
			return vim.env.SNIPPET_SYNC_SCRIPT
		end
		return nil, "SNIPPET_SYNC_SCRIPT is not readable: " .. vim.env.SNIPPET_SYNC_SCRIPT
	end
	local info = debug.getinfo(1, "S")
	local src = info and info.source or ""
	if src:sub(1, 1) == "@" then
		src = src:sub(2)
	end
	if uv and uv.fs_realpath then
		src = uv.fs_realpath(src) or src
	end
	local root = src:match("^(.*)[/\\]home[/\\]vimfiles[/\\]nvim[/\\]lua[/\\]dotfiles[/\\]snippet_edit%.lua$")
	if root then
		local candidate = root .. "/script/snippet-sync.py"
		if vim.fn.filereadable(candidate) == 1 then
			return candidate
		end
	end
	local deployed = vim.fn.expand("~/.dotfiles/script/snippet-sync.py")
	if vim.fn.filereadable(deployed) == 1 then
		return deployed
	end
	return nil, "script/snippet-sync.py not found (checked module checkout and ~/.dotfiles)"
end

-- Run `snippet-sync.py <subcmd> [lang]`. Returns true, trimmed stdout on
-- exit 0; false, reason (stderr preferred, stdout fallback) otherwise.
local function run_sync(subcmd, lang)
	local py, perr = find_python()
	if not py then
		return false, perr
	end
	local script, serr = find_script()
	if not script then
		return false, serr
	end
	local argv = { unpack(py) }
	argv[#argv + 1] = script
	argv[#argv + 1] = subcmd
	if lang then
		argv[#argv + 1] = lang
	end
	local ok, res = pcall(function()
		return vim.system(argv, { text = true }):wait()
	end)
	if not ok then
		return false, "cannot run snippet-sync.py: " .. tostring(res)
	end
	if res.code ~= 0 then
		local detail = (res.stderr or ""):gsub("%s+$", "")
		if detail == "" then
			detail = (res.stdout or ""):gsub("%s+$", "")
		end
		return false, detail ~= "" and detail or ("snippet-sync.py exited " .. tostring(res.code))
	end
	return true, (res.stdout or ""):gsub("%s+$", "")
end

-- The :SnippetEdit contract: snippet-sync.py edit performs the whole
-- transaction (manifest registration + snippet file creation under the
-- OS-level manifest lock, rolled back together on any failure). This
-- adapter refuses with the script's reason BEFORE anything changes when
-- Python or the script cannot be resolved.
function M.edit(lang)
	lang = vim.trim(lang or "")
	if lang == "" or not lang:match("^[%w_+%-]+$") then
		notify("invalid language '" .. lang .. "'")
		return false
	end
	local ok, out = run_sync("edit", lang)
	if not ok then
		notify(out)
		return false
	end
	local path = out:match("^edited%s+(.+)$")
	if not path then
		notify("unexpected snippet-sync.py output: " .. out)
		return false
	end
	vim.cmd("edit " .. vim.fn.fnameescape(path))
	return true
end

-- :SnippetReload path: snippet-sync.py register syncs every drifted
-- snippet file into the manifest (same lock + verified write). Returns
-- 1 when the manifest changed, 0 when already in sync; notifies the
-- failure reason and returns 0 on error so the reload still proceeds.
function M.ensure_all_registered()
	local ok, out = run_sync("register")
	if not ok then
		vim.notify("SnippetReload: " .. out, vim.log.levels.WARN)
		return 0
	end
	return out:match("^updated") and 1 or 0
end

return M
