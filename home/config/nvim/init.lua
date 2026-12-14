-- Thin Neovim entry point. The whole directory is deployed as one unit:
-- POSIX links ~/.config/nvim and Windows links %LOCALAPPDATA%\nvim (both to
-- this home/config/nvim directory via home/manifest). It sources the
-- canonical config, home/vimfiles/nvim/init.lua, so the configuration is
-- never duplicated across operating systems.
local shared = vim.fn.expand("~/vimfiles/nvim/init.lua")
if vim.fn.filereadable(shared) == 1 then
	vim.cmd.source(shared)
else
	vim.notify("dotfiles: missing " .. shared .. " (run script/link)", vim.log.levels.WARN)
end
