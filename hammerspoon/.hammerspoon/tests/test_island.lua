-- Exercise the HUD with a fake clock and canvas (no UI or caffeine changes).
local test = {}

function test.run()
    local now, reduce_motion = 0, false
    local timers, canvases = {}, {}
    local function schedule(delay, callback, repeats)
        local timer = { due = now + delay, active = true }
        function timer:stop()
            self.active = false
        end
        function timer:fire()
            self.active = repeats
            self.due = self.due + delay
            callback()
        end
        table.insert(timers, timer)
        return timer
    end

    local function advance(seconds)
        local target = now + seconds
        while true do
            local next_timer
            for _, timer in ipairs(timers) do
                if
                    timer.active
                    and timer.due <= target
                    and (not next_timer or timer.due < next_timer.due)
                then
                    next_timer = timer
                end
            end
            if not next_timer then
                break
            end
            now = next_timer.due
            next_timer:fire()
        end
        now = target
    end

    local env = setmetatable({
        hs = {
            execute = function()
                return reduce_motion and "1\n" or "0\n"
            end,
            timer = {
                absoluteTime = function()
                    return now * 1e9
                end,
                doEvery = function(delay, callback)
                    return schedule(delay, callback, true)
                end,
                doAfter = function(delay, callback)
                    return schedule(delay, callback, false)
                end,
            },
            screen = {
                mainScreen = function()
                    return {
                        frame = function()
                            return { x = 0, y = 24, w = 1000, h = 800 }
                        end,
                    }
                end,
            },
            drawing = {
                getTextDrawingSize = function(text)
                    return { w = #text * 7.2, h = 16 }
                end,
            },
            canvas = {
                windowLevels = { overlay = 1 },
                new = function(frame)
                    local canvas = {}
                    function canvas:appendElements(...)
                        for i, element in ipairs({ ... }) do
                            self[i] = element
                        end
                    end
                    function canvas:frame()
                        return frame
                    end
                    function canvas:alpha(value)
                        self.opacity = value
                    end
                    function canvas:level()
                        return self
                    end
                    function canvas:show() end
                    function canvas:delete()
                        self.deleted = true
                    end
                    table.insert(canvases, canvas)
                    return canvas
                end,
            },
        },
    }, { __index = _G })
    local island = assert(loadfile(hs.configdir .. "/modules/island.lua", "t", env))()
    local function near(a, b)
        return math.abs(a - b) < 0.001
    end

    island.show("Reloaded", "top")
    local canvas = canvases[1]
    local function check_anchor()
        local shape, text = canvas[1].frame, canvas[2].frame
        assert(shape.y == 20, "top edge should stay anchored")
        local radii = canvas[1].roundedRectRadii
        assert(radii.xRadius == shape.h / 2 and radii.yRadius == shape.h / 2, "keep the pill shape")
        assert(near(shape.x + shape.w / 2, canvas:frame().w / 2))
        assert(near(text.x + text.w / 2, shape.x + shape.w / 2))
        assert(text.y + text.h / 2 == 48, "text should stay at its final vertical position")
    end
    local resting = canvas[1].frame
    assert(near(resting.w, 200 * 326 / 378) and near(resting.h, 56 * 96 / 388))
    assert(canvas.opacity == 0 and canvas[2].textColor.alpha == 0)
    island.show("Caffeine Enabled", "top")
    assert(canvas[2].text == "", "an invisible label should update immediately")
    local prefix, enabled, disabled = canvas[3], canvas[4], canvas[5]
    local prefix_frame = prefix.frame
    assert(prefix.text == "Caffeine" and enabled.text == "Enabled" and disabled.text == "Disabled")
    assert(enabled.frame.x == disabled.frame.x and enabled.frame.w == disabled.frame.w)
    assert(prefix_frame.x + prefix_frame.w < enabled.frame.x)
    advance(0.07)
    check_anchor()
    assert(canvas[1].frame.h > resting.h and prefix.textColor.alpha == 0)
    advance(0.045)
    assert(prefix.textColor.alpha > 0 and prefix.textColor.alpha < 1)
    assert(prefix.frame == prefix_frame and enabled.textColor.alpha == prefix.textColor.alpha)
    assert(disabled.textColor.alpha == 0 and canvas[2].textColor.alpha == 0)
    advance(0.04)
    check_anchor()
    local peak = canvas[1].frame
    assert(near(peak.h, 56 * 397 / 388), "peak should occur at 150 ms")
    assert(peak.y + peak.h <= canvas:frame().h and peak.x >= 0, "overshoot must fit")
    advance(0.22)
    check_anchor()
    assert(canvas[1].frame.w == 200 and canvas[1].frame.h == 56)

    -- Refresh near the end of the original hold to distinguish extending it from a no-op.
    advance(1.05)
    island.show("Caffeine Disabled", "top")
    advance(0.07)
    local blend = enabled.textColor.alpha
    assert(prefix.frame == prefix_frame and prefix.textColor.alpha == 1)
    assert(blend > 0 and blend < 1 and near(blend + disabled.textColor.alpha, 1))
    island.show("Caffeine Enabled", "top")
    assert(enabled.textColor.alpha == blend, "rapid toggles should resume from the current blend")
    advance(0.02)
    assert(enabled.textColor.alpha > blend and prefix.textColor.alpha == 1)
    island.show("Caffeine Disabled", "top")
    advance(1.06)
    assert(enabled.textColor.alpha == 0 and disabled.textColor.alpha == 1 and #canvases == 1)
    assert(
        canvas.opacity == 1 and canvas[1].frame.h == 56,
        "refresh should extend the hold without replaying the opening"
    )

    advance(0.248)
    check_anchor()
    local closing = canvas[1].frame
    assert(closing.h > 32 and closing.h < 34, "collapse should follow its own curve")
    assert(canvas.opacity == 1 and prefix.textColor.alpha == 0)
    island.show("Caffeine Enabled", "top")
    assert(canvas[1].frame == closing, "reversing the exit should not jump")
    advance(0.25)
    assert(
        #canvases == 1 and canvas.opacity == 1 and canvas[1].frame.h == 56,
        "a new message should reverse the exit on the same canvas"
    )
    advance(1.5)
    check_anchor()
    assert(canvas.deleted and canvas.opacity == 0, "the refreshed canvas should still dismiss")
    assert(prefix.frame.x == prefix_frame.x and prefix.frame.y == prefix_frame.y)
    assert(near(canvas[1].frame.h, resting.h), "exit should return to the resting pill")

    reduce_motion = true
    island.show("Reloaded", "top")
    canvas = canvases[2]
    advance(0.08)
    assert(canvas.opacity > 0 and canvas.opacity < 1, "Reduce Motion should fade in")
    check_anchor()
    assert(canvas[1].frame.w == 200 and canvas[1].frame.h == 56)
    advance(1.34)
    assert(canvas.opacity > 0 and canvas.opacity < 1, "Reduce Motion should fade out")
    check_anchor()
    assert(canvas[1].frame.w == 200 and canvas[1].frame.h == 56)
    island.show("Caffeine Enabled", "top")
    advance(0.25)
    assert(canvas[2].textColor.alpha == 0 and canvas[4].textColor.alpha == 1)
    island.show("Caffeine Disabled", "top")
    advance(0.07)
    assert(canvas[3].textColor.alpha == 1 and canvas[5].textColor.alpha > 0)
    island.dismiss()
    advance(2)
    assert(canvas.deleted, "dismiss should cancel both animation timers")

    reduce_motion = false
    island.show("Reloaded", "bottom")
    canvas = canvases[3]
    assert(canvas[1].frame.w == 34 and canvas[1].frame.h == 14)
    advance(0.23)
    assert(canvas[1].frame.w == 200 and canvas[1].frame.h == 40)
    advance(1.4)
    assert(canvas.deleted, "bottom HUD should keep its shorter timing")
    print(
        "PASS: island motion, anchored text, state crossfade, hold extension, bottom HUD, and Reduce Motion"
    )
end

return test
