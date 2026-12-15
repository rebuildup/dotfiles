-- Dotfiles snippet loader (dotfiles#360 final contract).
--
-- The canonical snippet source is the directory itself:
-- home/snippets/vscode/<lang>.json. There is no manifest — every *.json
-- file's stem is its filetype, plus the static aliases kept from the
-- retired package.json (typescript->typescriptreact,
-- javascript->javascriptreact, cpp->c). New languages need no registration:
-- adding or deleting a file and running :SnippetReload is the whole
-- contract.
--
-- Snippet bodies are parsed by LuaSnip's own from_vscode loader cache
-- (prefix/body/description, luasnip.wordTrig/priority/autotrigger all keep
-- their meaning); this module only enumerates files and registers the
-- results through the public ls.add_snippets with a session-scoped key
-- per filetype, so a reload replaces this module's snippets instead of
-- duplicating them and never touches other collections. An invalid JSON
-- file is reported with its path and reason; nothing on disk changes.
--
-- Loaded via dofile() from init.lua; returns a table with load()/reload().

local M = {}

-- Extra filetypes a stem also serves (was contributes.snippets aliases).
local EXTRA_FTS = {
	typescript = { "typescriptreact" },
	javascript = { "javascriptreact" },
	cpp = { "c" },
}

local KEY_PREFIX = "dotfiles.snippets."

-- Filetypes this module has registered, so a deleted file's snippets can
-- be invalidated even though no new add_snippets call names that ft.
local registered = {}

local function vscode_dir()
	local dir = vim.env.DOTFILES_SNIPPETS_DIR
	if dir and dir ~= "" then
		return dir
	end
	return vim.fn.expand("~/.dotfiles/home/snippets/vscode")
end

local function fts_for(stem)
	local fts = { stem }
	for _, alias in ipairs(EXTRA_FTS[stem] or {}) do
		fts[#fts + 1] = alias
	end
	return fts
end

local function sync()
	local dir = vscode_dir()
	if vim.fn.isdirectory(dir) ~= 1 then
		vim.notify("dotfiles snippets: directory not found: " .. dir, vim.log.levels.WARN)
		return
	end

	-- LuaSnip may not be set up yet when this runs at startup; the caller
	-- (init.lua) invokes load() from inside the plugin's config function.
	local ls = require("luasnip")
	-- Requiring the loader installs Data.vscode_cache, the same parse path
	-- from_vscode.load_standalone uses (respect_scope=false: the stem, not
	-- a scope field, decides the filetype — same as the old manifest).
	require("luasnip.loaders.from_vscode")
	local cache = require("luasnip.loaders.data").vscode_cache

	-- Group this module's snippets per filetype. cache:fetch re-reads on
	-- mtime change, so reload always sees current bytes; repeat fetches of
	-- one path return independent addable copies, matching upstream's
	-- per-(file,filetype) registration.
	local by_ft = {}
	local desired = {}
	for _, path in ipairs(vim.fn.globpath(dir, "*.json", false, true)) do
		local stem = vim.fn.fnamemodify(path, ":t"):match("^(.*)%.json$")
		if stem and stem ~= "" then
			-- One protected call covers read, strict-JSON validation, and
			-- the cache parse: any failure (unreadable file, a directory
			-- named *.json, parser-rejected content) notifies this path
			-- and leaves every other file loading normally.
			local ok, per_ft = pcall(function()
				vim.json.decode(table.concat(vim.fn.readfile(path), "\n"))
				-- Warm the cache, then register only cache-HIT results. A
				-- fetch miss returns the cached originals themselves; if
				-- those were ever registered, same-key invalidation on
				-- reload would poison them, and every later duplicate
				-- would be born invalidated (duplicates copy the flag).
				-- The originals therefore stay out of the collection and
				-- every generation we register is an independent copy.
				cache:fetch(path)
				local out = {}
				for _, ft in ipairs(fts_for(stem)) do
					out[ft] = cache:fetch(path).snippets
				end
				return out
			end)
			if not ok then
				vim.notify(
					("dotfiles snippets: cannot load %s: %s"):format(path, per_ft),
					vim.log.levels.ERROR
				)
			else
				for ft, snips in pairs(per_ft) do
					by_ft[ft] = by_ft[ft] or {}
					vim.list_extend(by_ft[ft], snips)
					desired[ft] = true
				end
			end
		end
	end

	for ft, snips in pairs(by_ft) do
		ls.add_snippets(ft, snips, { key = KEY_PREFIX .. ft })
		registered[ft] = true
	end
	for ft in pairs(registered) do
		if not desired[ft] then
			ls.add_snippets(ft, {}, { key = KEY_PREFIX .. ft, refresh_notify = false })
			registered[ft] = nil
		end
	end
	-- add_snippets only marks same-key snippets invalidated; they would
	-- linger (and still match) until 100 accumulate. Collect them now so a
	-- reload reflects deletions/changes immediately.
	ls.clean_invalidated({})
end

M.load = sync
M.reload = sync

return M
