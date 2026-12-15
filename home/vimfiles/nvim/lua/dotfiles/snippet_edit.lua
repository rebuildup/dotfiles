-- SnippetEdit / snippet registration helpers (dotfiles#360).
--
-- LuaSnip's from_vscode loader only consumes files listed in
-- home/snippets/package.json contributes.snippets, so a snippet file
-- created without a manifest entry loads on the GUI editors but never in
-- Neovim. These helpers keep the two in lockstep: registration is
-- completed BEFORE a new file is created, and a registration that cannot
-- be written is reported with its reason instead of leaving a silently
-- unloaded file behind.
--
-- Loaded via dofile() from init.lua; returns a table. All paths default
-- to the deployed snippets root but accept an override for tests.

local M = {}

local DEFAULT_ROOT = vim.fn.expand("~/.dotfiles/home/snippets")

local LANG_PATTERN = "^[%w_+%-]+$"

local function entry_path(lang)
	return "./vscode/" .. lang .. ".json"
end

local function read_manifest(pkg_path)
	if vim.fn.filereadable(pkg_path) ~= 1 then
		return nil, "missing " .. pkg_path
	end
	local ok, data = pcall(vim.fn.json_decode, table.concat(vim.fn.readfile(pkg_path), "\n"))
	if not ok or type(data) ~= "table" then
		return nil, "invalid JSON in " .. pkg_path
	end
	return data
end

local function is_registered(snippets, lang)
	local want = entry_path(lang)
	for _, entry in ipairs(snippets) do
		if type(entry) == "table" and entry.path == want then
			return true
		end
	end
	return false
end

-- writefile() returns 0 on success and -1 on failure; a throw is also a
-- failure. Neither may be treated as success.
local function checked_writefile(lines, path)
	local ok, rc = pcall(vim.fn.writefile, lines, path)
	if not ok then
		return nil, "write failed: " .. tostring(rc)
	end
	if rc ~= 0 then
		return nil, "writefile returned " .. tostring(rc)
	end
	return true
end

local function file_bytes(path)
	if vim.fn.filereadable(path) ~= 1 then
		return nil
	end
	return table.concat(vim.fn.readfile(path), "\n")
end

-- Atomically-ish replace `path` with `content`: write a sibling temp
-- file, verify its bytes, move the original aside, move the temp into
-- place, verify the committed bytes, then drop the backup. Any failure
-- restores the original so package.json is never left truncated or
-- half-written. Returns true or nil, reason.
local function replace_file_verified(content, path)
	local uv = vim.uv or vim.loop
	local pid = uv and uv.os_getpid and uv.os_getpid() or 0
	local stamp = tostring(pid) .. "-" .. tostring(os.time()) .. "-" .. tostring(math.random(100000000))
	local tmp = path .. ".tmp-" .. stamp
	local bak = path .. ".bak-" .. stamp
	local function cleanup_tmp()
		if vim.fn.filereadable(tmp) == 1 then
			pcall(vim.fn.delete, tmp)
		end
	end

	local ok, err = checked_writefile({ content }, tmp)
	if not ok then
		return nil, err .. " (" .. tmp .. ")"
	end
	if file_bytes(tmp) ~= content then
		cleanup_tmp()
		return nil, "temp write verification failed (" .. tmp .. ")"
	end

	local had_original = vim.fn.filereadable(path) == 1
	if had_original then
		local rok, rr, re = pcall(os.rename, path, bak)
		if not rok or rr == nil or rr == false then
			cleanup_tmp()
			return nil, "could not move original aside: " .. tostring(rok and (re or rr) or rr)
		end
	end
	local cok, r1, r2 = pcall(os.rename, tmp, path)
	if not cok or r1 == nil or r1 == false or vim.fn.filereadable(path) ~= 1 then
		if had_original and vim.fn.filereadable(bak) == 1 then
			pcall(os.rename, bak, path)
		end
		cleanup_tmp()
		return nil, "commit failed: " .. tostring(cok and (r2 or r1) or r1)
	end
	if file_bytes(path) ~= content then
		if had_original and vim.fn.filereadable(bak) == 1 then
			pcall(vim.fn.delete, path)
			pcall(os.rename, bak, path)
		else
			pcall(vim.fn.delete, path)
		end
		cleanup_tmp()
		return nil, "committed content verification failed"
	end
	if had_original and vim.fn.filereadable(bak) == 1 then
		pcall(vim.fn.delete, bak)
	end
	return true
end

-- Ensure package.json contributes.snippets contains an entry for
-- ./vscode/<lang>.json. Returns true when registered (already or after
-- writing), or false, reason when the manifest cannot be updated — the
-- caller must not create the snippet file in that case. On failure the
-- existing package.json is preserved byte-for-byte.
function M.ensure_registered(lang, root)
	root = root or DEFAULT_ROOT
	local pkg_path = root .. "/package.json"
	local pkg, err = read_manifest(pkg_path)
	if not pkg then
		return false, err
	end
	if type(pkg.contributes) ~= "table" then
		return false, "package.json has no contributes table"
	end
	local snippets = pkg.contributes.snippets
	local islist = vim.islist or vim.tbl_islist
	if snippets == nil then
		snippets = {}
		pkg.contributes.snippets = snippets
	elseif type(snippets) ~= "table" or not islist(snippets) then
		return false, "contributes.snippets is not a list"
	end
	if is_registered(snippets, lang) then
		return true, "present"
	end
	table.insert(snippets, { language = lang, path = entry_path(lang) })
	local ok, encoded = pcall(vim.fn.json_encode, pkg)
	if not ok then
		return false, "cannot encode package.json"
	end
	local written, werr = replace_file_verified(encoded, pkg_path)
	if not written then
		return false, "cannot write package.json: " .. tostring(werr)
	end
	return true, "added"
end

-- Register every unregistered <name>.json under <root>/vscode so a file
-- that appeared by any path (manual edit, git pull, another tool) is
-- loaded by the next reload instead of drifting silently.
function M.ensure_all_registered(root)
	root = root or DEFAULT_ROOT
	local vscode = root .. "/vscode"
	if vim.fn.isdirectory(vscode) ~= 1 then
		return 0
	end
	local added = 0
	for _, name in ipairs(vim.fn.glob(vscode .. "/*.json", false, true)) do
		local lang = vim.fn.fnamemodify(name, ":t:r")
		if lang:match(LANG_PATTERN) then
			local ok, status = M.ensure_registered(lang, root)
			if ok and status == "added" then
				added = added + 1
			elseif not ok then
				vim.notify(
					"SnippetReload: cannot register '" .. lang .. "': " .. tostring(status),
					vim.log.levels.WARN
				)
			end
		end
	end
	return added
end

-- The :SnippetEdit contract: validate the language, complete manifest
-- registration BEFORE the file exists, then create and open it. Returns
-- true when the file was opened for editing.
function M.edit(lang, root)
	root = root or DEFAULT_ROOT
	lang = vim.trim(lang or "")
	if lang == "" or not lang:match(LANG_PATTERN) then
		vim.notify("SnippetEdit: invalid language '" .. lang .. "'", vim.log.levels.ERROR)
		return false
	end
	local registered, reason = M.ensure_registered(lang, root)
	if not registered then
		vim.notify(
			"SnippetEdit: cannot register '" .. lang .. "' in " .. root .. "/package.json: " .. reason,
			vim.log.levels.ERROR
		)
		return false
	end
	local file = root .. "/vscode/" .. lang .. ".json"
	vim.fn.mkdir(root .. "/vscode", "p")
	if vim.fn.filereadable(file) == 0 then
		local written, werr = checked_writefile({ "{}" }, file)
		if not written then
			-- Do not leave a partial snippet file behind.
			if vim.fn.filereadable(file) == 1 then
				pcall(vim.fn.delete, file)
			end
			vim.notify(
				"SnippetEdit: registered '" .. lang .. "' but cannot create " .. file .. ": " .. tostring(werr),
				vim.log.levels.ERROR
			)
			return false
		end
	end
	vim.cmd("edit " .. vim.fn.fnameescape(file))
	return true
end

return M
