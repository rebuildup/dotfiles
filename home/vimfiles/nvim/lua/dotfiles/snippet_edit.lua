-- SnippetEdit / snippet registration helpers (dotfiles#360).
--
-- LuaSnip's from_vscode loader only consumes files listed in
-- home/snippets/package.json contributes.snippets, so a snippet file
-- created without a manifest entry loads on the GUI editors but never in
-- Neovim. These helpers keep the two in lockstep on the normal edit path.
--
-- Manifest update contract (shared with script/snippet-sync.py, ADR-0033):
--   1. Every writer holds <package.json>.lock, created exclusively and
--      broken only when stale (>30s), so two registrations can never
--      overwrite each other's update.
--   2. The new manifest is written to a sibling temp file, verified
--      byte-for-byte, committed by atomic rename, and the committed
--      bytes are read back before success is reported.
--   3. The previous bytes are preserved at a sibling .bak until the
--      commit verifies; a failed restore reports that exact path.
--   4. :SnippetEdit registers AND creates the snippet file inside the
--      same lock, so a file-creation failure rolls the registration
--      back instead of leaving a dangling entry.
--
-- Loaded via dofile() from init.lua; returns a table. All paths default
-- to the deployed snippets root but accept an override for tests.

local M = {}

local DEFAULT_ROOT = vim.fn.expand("~/.dotfiles/home/snippets")

local LANG_PATTERN = "^[%w_+%-]+$"
local LOCK_STALE_S = 30
local LOCK_WAIT_S = 3

local uv = vim.uv or vim.loop

local function entry_path(lang)
	return "./vscode/" .. lang .. ".json"
end

local function uniq()
	local pid = uv and uv.os_getpid and uv.os_getpid() or 0
	return tostring(pid) .. "-" .. tostring(os.time()) .. "-" .. tostring(math.random(100000000))
end

-- Byte-exact read; nil when the file is absent or unreadable.
local function read_raw(path)
	local ok, data = pcall(function()
		local f = assert(io.open(path, "rb"))
		local d = f:read("*a")
		f:close()
		return d
	end)
	if not ok then
		return nil
	end
	return data
end

-- Write exactly `content` bytes. Returns true, or nil, reason. A short
-- write, a throw, or a failed close is a failure — never success.
local function write_raw(path, content)
	local pok, f_or_err = pcall(io.open, path, "wb")
	if not pok or not f_or_err then
		return nil, "cannot open " .. path .. ": " .. tostring(f_or_err)
	end
	local f = f_or_err
	local wok, w1, w2 = pcall(function()
		return f:write(content)
	end)
	local cok, c1, c2 = pcall(function()
		return f:close()
	end)
	if not wok or w1 == nil or w1 == false then
		return nil, "write failed: " .. tostring(wok and (w2 or w1) or w1)
	end
	if not cok or c1 == nil or c1 == false then
		return nil, "close failed: " .. tostring(cok and (c2 or c1) or c1)
	end
	return true
end

local function remove_file(path)
	pcall(os.remove, path)
end

-- Exclusive create of <pkg>.lock. Returns the lock path, or nil, reason.
-- A lock older than LOCK_STALE_S is treated as abandoned (its writer
-- died); a live lock is waited on briefly, then reported — never stolen.
local function acquire_lock(pkg_path)
	if not uv or not uv.fs_open then
		return nil, "libuv unavailable; cannot serialize manifest updates"
	end
	local lock = pkg_path .. ".lock"
	local deadline = uv.hrtime() / 1e9 + LOCK_WAIT_S
	while true do
		local fd, ferr = uv.fs_open(lock, "wx", 420)
		if fd then
			uv.fs_close(fd)
			return lock
		end
		if ferr and not tostring(ferr):match("EEXIST") then
			return nil, "cannot create manifest lock " .. lock .. ": " .. tostring(ferr)
		end
		local stat = uv.fs_stat(lock)
		local mtime = stat and stat.mtime and (stat.mtime.sec or stat.mtime)
		if mtime and os.time() - mtime > LOCK_STALE_S then
			remove_file(lock)
		end
		if uv.hrtime() / 1e9 >= deadline then
			return nil, "manifest is locked by another writer (" .. lock .. ")"
		end
		vim.wait(20)
	end
end

local function release_lock(lock)
	remove_file(lock)
end

-- Replace `path` with `content` (exact bytes) atomically: sibling temp
-- write + byte verify, preservation copy of the current bytes at .bak,
-- atomic rename commit, committed-byte re-read, then backup removal.
-- Any failure either leaves the original untouched or restores it;
-- when even the restore fails the preserved location is returned so the
-- caller can report it. Returns true, or nil, reason[, preserved_path].
local function replace_file_verified(content, path)
	local stamp = uniq()
	local tmp = path .. ".tmp-" .. stamp
	local bak = path .. ".bak-" .. stamp
	local orig = read_raw(path)

	local function bail(reason, preserved)
		remove_file(tmp)
		if not preserved then
			remove_file(bak)
		end
		return nil, reason, preserved
	end

	local ok, err = write_raw(tmp, content)
	if not ok then
		return bail("temp write failed: " .. tostring(err))
	end
	if read_raw(tmp) ~= content then
		return bail("temp write verification failed")
	end

	local have_bak = false
	if orig ~= nil then
		local bok, berr = write_raw(bak, orig)
		if not bok then
			return bail("backup write failed: " .. tostring(berr))
		end
		if read_raw(bak) ~= orig then
			return bail("backup verification failed")
		end
		have_bak = true
	end

	if not uv.fs_rename(tmp, path) then
		return bail("commit rename failed")
	end

	if read_raw(path) == content then
		remove_file(bak)
		return true
	end

	-- Committed bytes do not match: restore the original.
	local restored = false
	if orig == nil then
		restored = os.remove(path) == true
	else
		local rtmp = path .. ".restore-" .. stamp
		if write_raw(rtmp, orig) and uv.fs_rename(rtmp, path) and read_raw(path) == orig then
			restored = true
		end
		remove_file(rtmp)
	end
	if restored then
		remove_file(bak)
		return bail("committed content verification failed; original restored")
	end
	return bail(
		"committed content verification failed and restore failed",
		have_bak and bak or nil
	)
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

local function read_manifest(pkg_path)
	local raw = read_raw(pkg_path)
	if raw == nil then
		return nil, "missing or unreadable " .. pkg_path
	end
	local ok, data = pcall(vim.fn.json_decode, raw)
	if not ok or type(data) ~= "table" then
		return nil, "invalid JSON in " .. pkg_path
	end
	return raw, data
end

-- Register ./vscode/<lang>.json inside an already-held manifest lock.
-- Returns true, status, orig_raw or false, reason.
local function register_locked(lang, pkg_path)
	local raw, pkg = read_manifest(pkg_path)
	if not raw then
		return false, pkg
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
		return true, "present", raw
	end
	table.insert(snippets, { language = lang, path = entry_path(lang) })
	local ok, encoded = pcall(vim.fn.json_encode, pkg)
	if not ok then
		return false, "cannot encode package.json"
	end
	local written, werr, preserved = replace_file_verified(encoded .. "\n", pkg_path)
	if not written then
		local msg = "cannot write package.json: " .. tostring(werr)
		if preserved then
			msg = msg .. " (original preserved at " .. preserved .. ")"
		end
		return false, msg
	end
	return true, "added", raw
end

-- Ensure package.json contributes.snippets contains an entry for
-- ./vscode/<lang>.json under the manifest lock. Returns true, status,
-- or false, reason — the caller must not create the snippet file when
-- registration fails, and the existing package.json is preserved
-- byte-for-byte on every failure path.
function M.ensure_registered(lang, root)
	root = root or DEFAULT_ROOT
	local pkg_path = root .. "/package.json"
	local lock, lerr = acquire_lock(pkg_path)
	if not lock then
		return false, lerr
	end
	local pok, a, b, c = pcall(register_locked, lang, pkg_path)
	release_lock(lock)
	if not pok then
		return false, "internal error: " .. tostring(a)
	end
	return a, b, c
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

-- The :SnippetEdit contract: validate the language, then under ONE
-- manifest lock register the entry AND create the snippet file. If the
-- file cannot be written, a registration this call added is rolled back
-- so no dangling manifest entry or partial file is left behind.
-- Returns true when the file was opened for editing.
function M.edit(lang, root)
	root = root or DEFAULT_ROOT
	lang = vim.trim(lang or "")
	if lang == "" or not lang:match(LANG_PATTERN) then
		vim.notify("SnippetEdit: invalid language '" .. lang .. "'", vim.log.levels.ERROR)
		return false
	end
	local pkg_path = root .. "/package.json"
	local lock, lerr = acquire_lock(pkg_path)
	if not lock then
		vim.notify("SnippetEdit: " .. lerr, vim.log.levels.ERROR)
		return false
	end
	local file = root .. "/vscode/" .. lang .. ".json"
	local pok, res, detail = pcall(function()
		local ok, status, orig = register_locked(lang, pkg_path)
		if not ok then
			return false, status
		end
		vim.fn.mkdir(root .. "/vscode", "p")
		if vim.fn.filereadable(file) == 0 then
			local wok, werr = write_raw(file, "{}\n")
			if not wok then
				if status == "added" then
					local rok, rerr, preserved = replace_file_verified(orig, pkg_path)
					if not rok then
						local msg = "cannot create " .. file .. ": " .. tostring(werr)
						msg = msg .. "; manifest rollback failed: " .. tostring(rerr)
						if preserved then
							msg = msg .. " (original preserved at " .. preserved .. ")"
						end
						return false, msg
					end
				end
				return false, "cannot create " .. file .. ": " .. tostring(werr)
			end
		end
		return true
	end)
	release_lock(lock)
	if not pok then
		vim.notify("SnippetEdit: internal error: " .. tostring(res), vim.log.levels.ERROR)
		return false
	end
	if res ~= true then
		vim.notify("SnippetEdit: " .. tostring(detail), vim.log.levels.ERROR)
		return false
	end
	vim.cmd("edit " .. vim.fn.fnameescape(file))
	return true
end

return M
