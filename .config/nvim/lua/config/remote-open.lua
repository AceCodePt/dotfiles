-- gx / vim.ui.open: use the local desktop when there is one, otherwise hand
-- the target back to the home machine over SSH (headless VMs, remote servers).
local HOST = vim.env.REMOTE_OPEN_HOST or "sagi@omarchy"

local function has_display()
  return (vim.env.WAYLAND_DISPLAY or vim.env.DISPLAY) ~= nil
end

local function copy_to_desktop(target)
  if not vim.api.nvim_ui_send then
    return
  end
  vim.api.nvim_ui_send(("\027]52;c;%s\027\\"):format(vim.base64.encode(target)))
end

local function open_on_desktop(target)
  vim.system({
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    HOST,
    -- The target arrives on stdin and is expanded inside quotes, so URLs can
    -- never be interpreted as shell code on the home machine.
    'systemd-run --user --quiet --collect -- xdg-open "$(cat)"',
  }, { stdin = target .. "\n", text = true }, function(res)
    if res.code == 0 then
      return
    end
    copy_to_desktop(target)
    vim.notify(
      string.format("Could not open on %s — copied to clipboard", HOST),
      vim.log.levels.WARN
    )
  end)
end

if vim.ui.open and vim.system then
  local open = vim.ui.open
  vim.ui.open = function(path, opt)
    if not opt and not has_display() and type(path) == "string" then
      open_on_desktop(path)
      return nil
    end
    return open(path, opt)
  end
end
