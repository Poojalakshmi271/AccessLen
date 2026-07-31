with open('public/app.js', 'r', encoding='utf-8') as f:
    content = f.read()

content = content.replace("'input[onchange*=\"\\\\'voice\\\\'\"]'", "`input[onchange*=\"'voice'\"]`")
content = content.replace("'input[onchange*=\"\\\\'alerts\\\\'\"]'", "`input[onchange*=\"'alerts'\"]`")
content = content.replace("'input[onchange*=\"\\\\'haptic\\\\'\"]'", "`input[onchange*=\"'haptic'\"]`")

with open('public/app.js', 'w', encoding='utf-8') as f:
    f.write(content)
