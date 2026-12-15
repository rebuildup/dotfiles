-- :SnippetEdit adapter (dotfiles#360 final contract).
--
-- Opens the canonical snippet JSON for <lang> —
-- home/snippets/vscode/<lang>.json — in a normal edit buffer. There is no
-- registration step and no Python: an absent file becomes an unsaved
-- buffer holding an empty JSON object that only the standard :write
-- persists, an existing file is edited in place, and non-regular-file
-- kinds (directory, symlink, device, ...) are refused.
--
-- Loaded via dofile() from init.lua; returns a table.

local M = {}

local function notify(msg, lvl)
	vim.notify("SnippetEdit: " .. msg, lvl or vim.log.levels.ERROR)
end

local function vscode_dir()
	local dir = vim.env.DOTFILES_SNIPPETS_DIR
	if dir and dir ~= "" then
		return dir
	end
	return vim.fn.expand("~/.dotfiles/home/snippets/vscode")
end

function M.edit(lang)
	lang = vim.trim(lang or "")
	if lang == "" or not lang:match("^[%w_+%-]+$") then
		notify("invalid language '" .. lang .. "'")
		return false
	end
	local dir = vscode_dir()
	if vim.fn.isdirectory(dir) ~= 1 then
		notify("snippet directory not found: " .. dir)
		return false
	end
	local path = dir .. "/" .. lang .. ".json"
	local kind = vim.fn.getftype(path)
	if kind ~= "" and kind ~= "file" then
		notify("refusing " .. path .. " (" .. kind .. " is not a regular file)")
		return false
	end
	if kind == "file" then
		if vim.fn.filereadable(path) ~= 1 then
			notify(path .. " is not readable")
			return false
		end
		vim.cmd("edit " .. vim.fn.fnameescape(path))
		return true
	end
	-- Absent: open the would-be path as a buffer and seed it with an empty
	-- JSON object — but only while the buffer is pristine, so re-editing a
	-- path whose unsaved buffer already has content never clobbers it.
	vim.cmd("edit " .. vim.fn.fnameescape(path))
	local buf = vim.api.nvim_get_current_buf()
	if not vim.bo[buf].modified
		and vim.api.nvim_buf_line_count(buf) == 1
		and vim.api.nvim_buf_get_lines(buf, 0, -1, false)[1] == ""
	then
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "{}" })
	end
	vim.bo[buf].filetype = "json"
	return true
end

return M
