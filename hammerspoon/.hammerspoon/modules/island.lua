local obj = {}
local width, height = 200, 40
local hold = 1.2
local open_duration, close_duration = 0.21, 0.16
local top_gap, top_height, top_padding = 20, 56, 2
local matte = { white = 0.12 }

-- Width/height samples from Apple's 30 fps Face ID promo, starting at frames
-- 39 and 103. Keep the measured timing and relative travel, but fit a desktop HUD.
local top_open = {
    { 326, 96 },
    { 331, 114 },
    { 338, 157 },
    { 348, 206 },
    { 356, 251 },
    { 362, 289 },
    { 370, 333 },
    { 374, 360 },
    { 376, 377 },
    { 378, 387 },
    { 380, 393 },
    { 380, 396 },
    { 380, 397 },
    { 380, 395 },
    { 380, 394 },
    { 380, 393 },
    { 380, 392 },
    { 380, 391 },
    { 380, 391 },
    { 380, 390 },
    { 380, 390 },
    { 379, 389 },
    { 378, 389 },
    { 378, 389 },
    { 378, 389 },
    { 378, 389 },
    { 378, 388 },
}
local top_close = {
    { 378, 388 },
    { 376, 375 },
    { 372, 346 },
    { 366, 308 },
    { 358, 269 },
    { 350, 223 },
    { 342, 179 },
    { 338, 156 },
    { 334, 133 },
    { 332, 120 },
    { 330, 108 },
    { 328, 102 },
    { 328, 99 },
    { 327, 97 },
    { 326, 96 },
}
-- Play the sampled curves faster for short desktop notifications.
local top_open_reference_duration = (#top_open - 1) / 30
local top_open_duration = top_open_reference_duration * 0.375
local top_close_duration = (#top_close - 1) / 30 * 0.625
local label_font, label_size, label_white = ".AppleSystemUIFontMedium", 13, 0.96
local hud, timer, label_timer
local phase, reduce_motion, at_top, exit_progress
local label, pending_label, label_height, label_top
local label_alpha, label_visibility
local caffeine_blend, caffeine_layout
local caffeine_titles = { ["Caffeine Enabled"] = 1, ["Caffeine Disabled"] = 0 }
local label_style = { font = label_font, size = label_size }

function obj.dismiss()
    if timer then
        timer:stop()
        timer = nil
    end
    if label_timer then
        label_timer:stop()
        label_timer = nil
    end
    pending_label = nil
    if hud then
        hud:delete()
        hud = nil
    end
end

local function system_reduces_motion()
    local value =
        hs.execute("/usr/bin/defaults read com.apple.universalaccess reduceMotion 2>/dev/null")
    return value:match("^%s*1%s*$") ~= nil
end

local function smoothstep(t)
    t = math.max(0, math.min(1, t))
    return t ^ 2 * (3 - 2 * t)
end

local function position_label()
    local padding = at_top and top_padding or 0
    hud[2].frame = { x = padding, y = label_top - label_height / 2, w = width, h = label_height }
    local layout = caffeine_layout
    local x = padding + (width - layout.prefix - layout.gap - layout.state) / 2
    local y = label_top - layout.height / 2
    hud[3].frame = { x = x, y = y, w = layout.prefix, h = layout.height }
    local suffix =
        { x = x + layout.prefix + layout.gap, y = y, w = layout.state, h = layout.height }
    hud[4].frame = suffix
    hud[5].frame = suffix
end

local function paint_label()
    local alpha = label_alpha * label_visibility
    local is_caffeine = caffeine_titles[label] ~= nil
    local caffeine_alpha = is_caffeine and alpha or 0
    hud[2].textColor = { white = label_white, alpha = is_caffeine and 0 or alpha }
    hud[3].textColor = { white = label_white, alpha = caffeine_alpha }
    hud[4].textColor = { white = label_white, alpha = caffeine_alpha * caffeine_blend }
    hud[5].textColor = { white = label_white, alpha = caffeine_alpha * (1 - caffeine_blend) }
end

local function set_label(title)
    label = title
    local state = caffeine_titles[title]
    caffeine_blend = state or 0
    local text = state == nil and title or ""
    label_height = math.ceil(hs.drawing.getTextDrawingSize(title, label_style).h)
    hud[2].text = text
    position_label()
end

local function measure_caffeine_layout()
    local prefix = hs.drawing.getTextDrawingSize("Caffeine", label_style)
    local enabled = hs.drawing.getTextDrawingSize("Enabled", label_style)
    local disabled = hs.drawing.getTextDrawingSize("Disabled", label_style)
    -- Center the group using a shared suffix slot so the prefix never shifts.
    return {
        prefix = math.ceil(prefix.w) + 1,
        state = math.ceil(math.max(enabled.w, disabled.w)) + 1,
        gap = 3,
        height = math.ceil(math.max(prefix.h, enabled.h, disabled.h)),
    }
end

local function text_element(text, alignment)
    return {
        type = "text",
        text = text,
        textFont = label_font,
        textSize = label_size,
        textAlignment = alignment,
    }
end

local function render_capsule(w, h, top)
    local radius = h / 2
    local padding = at_top and top_padding or 0
    hud[1].frame = { x = padding + (width - w) / 2, y = top, w = w, h = h }
    hud[1].roundedRectRadii = { xRadius = radius, yRadius = radius }
    if not at_top then
        label_top = top + h / 2
        position_label()
    end
end

local function render_top_shape(samples, fraction)
    local frame = fraction * (#samples - 1)
    local index = math.floor(frame) + 1
    local a, b = samples[index], samples[math.min(index + 1, #samples)]
    local t = frame % 1
    local w = (a[1] + (b[1] - a[1]) * t) * width / 378
    local h = (a[2] + (b[2] - a[2]) * t) * top_height / 388
    render_capsule(w, h, top_gap)
end

local function render_expansion(fraction)
    if reduce_motion then
        hud:alpha(fraction)
        return
    end

    if at_top then
        local reference_time = fraction * top_open_reference_duration
        render_top_shape(top_open, fraction)
        -- Reveal in the final layout after the shell nearly reaches full height.
        label_visibility = smoothstep((reference_time - 0.24) / 0.13)
        paint_label()
        -- Unlike the iPhone cutout, our resting pill is not persistent.
        hud:alpha(smoothstep(reference_time / 0.08))
        return
    end

    local remaining = 1 - fraction
    local w = width - (width - 34) * remaining ^ 3
    local h = height - (height - 14) * remaining ^ 2
    render_capsule(w, h, (height - h) / 2)
    label_visibility = smoothstep((fraction - 0.32) / 0.4)
    paint_label()
    hud:alpha(math.min(1, fraction * 5))
end

local function render_exit(fraction)
    exit_progress = fraction
    if at_top and not reduce_motion then
        render_top_shape(top_close, fraction)
        label_visibility = 1 - smoothstep(fraction / 0.32)
        paint_label()
        hud:alpha(1 - smoothstep((fraction - 0.75) / 0.25))
        return
    end
    local t = smoothstep(fraction)
    if not reduce_motion then
        local h = height - 9 * t
        render_capsule(width - 54 * t, h, (height - h) / 2)
        label_visibility = 1 - smoothstep(t / 0.65)
        paint_label()
    end
    hud:alpha(1 - t)
end

local function animate(seconds, render, on_done)
    local started = hs.timer.absoluteTime()
    local animation
    animation = hs.timer.doEvery(1 / 60, function()
        local elapsed = (hs.timer.absoluteTime() - started) / 1e9
        local t = math.min(1, elapsed / seconds)
        render(t)
        if t == 1 then
            animation:stop()
            on_done()
        end
    end)
    return animation
end

local function fade_label_to(target, seconds, on_done)
    local start = label_alpha
    if start == target then
        on_done()
        return
    end
    label_timer = animate(seconds * math.abs(target - start), function(t)
        label_alpha = start + (target - start) * smoothstep(t)
        paint_label()
    end, function()
        label_timer = nil
        on_done()
    end)
end

local function update_label(title)
    if pending_label then
        -- An update during fade-out replaces the pending text, not the timer.
        pending_label = title
    elseif title ~= label then
        if label_timer then
            label_timer:stop()
            label_timer = nil
        end
        if label_visibility == 0 then
            set_label(title)
            label_alpha = 1
            paint_label()
            return
        end
        local next_state = caffeine_titles[title]
        if caffeine_titles[label] ~= nil and next_state ~= nil then
            local start = caffeine_blend
            label = title
            if start ~= next_state then
                -- Reverse from the displayed blend on rapid toggles, never from a blank label.
                label_timer = animate(0.11 * math.abs(next_state - start), function(t)
                    caffeine_blend = start + (next_state - start) * smoothstep(t)
                    paint_label()
                end, function()
                    label_timer = nil
                end)
            end
            return
        end
        pending_label = title
        fade_label_to(0, 0.06, function()
            set_label(pending_label)
            pending_label = nil
            fade_label_to(1, 0.09, function() end)
        end)
    end
end

local function begin_hold()
    phase = "holding"
    timer = hs.timer.doAfter(hold, function()
        phase = "closing"
        local closing = reduce_motion and 0.18 or (at_top and top_close_duration or close_duration)
        timer = animate(closing, render_exit, function()
            timer = nil
            obj.dismiss()
        end)
    end)
end

local function refresh(title)
    update_label(title)
    if phase == "holding" then
        timer:stop()
        begin_hold()
    elseif phase == "closing" then
        timer:stop()
        phase = "opening"
        local start = exit_progress
        if start == 0 then
            begin_hold()
        else
            timer = animate(0.18 * start, function(t)
                render_exit(start * (1 - t))
            end, begin_hold)
        end
    end
end

-- Reuse the current HUD for successive messages, even if it is still moving.
function obj.show(title, position)
    assert(position == "top" or position == "bottom", 'HUD position must be "top" or "bottom"')
    local screen = hs.screen.mainScreen()
    if not screen then
        obj.dismiss()
        return
    end
    local frame = screen:frame()
    local inset = math.min(96, frame.h * 0.12)
    local x = frame.x + (frame.w - width) / 2
    local top = position == "top"
    local y = top and frame.y or frame.y + frame.h - inset - height
    local padding = top and top_padding or 0 -- leave room for the overshoot
    local previous = hud and hud:frame()
    if previous and at_top == top and previous.x == x - padding and previous.y == y then
        refresh(title)
        return
    end

    obj.dismiss()
    reduce_motion = system_reduces_motion()
    at_top = top
    local gap = top and top_gap or 0
    local expanded_height = top and top_height or height
    hud = hs.canvas.new({
        x = x - padding,
        y = y,
        w = width + 2 * padding,
        h = expanded_height + gap + padding,
    })
    hud:appendElements(
        { type = "rectangle", action = "fill", fillColor = matte },
        text_element("", "center"),
        text_element("Caffeine", "left"),
        text_element("Enabled", "left"),
        text_element("Disabled", "left")
    )
    caffeine_layout = measure_caffeine_layout()
    label_alpha, label_visibility = 1, 1
    exit_progress = 0
    label_top = gap + expanded_height / 2
    set_label(title)
    render_capsule(width, expanded_height, gap)
    paint_label()
    render_expansion(0)
    hud:level(hs.canvas.windowLevels.overlay):show()

    phase = "opening"
    local opening = reduce_motion and 0.15 or (top and top_open_duration or open_duration)
    timer = animate(opening, render_expansion, begin_hold)
end

return obj
