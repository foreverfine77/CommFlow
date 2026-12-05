-- Number labeled display equations in PDF while retaining native math in other formats.
function Pandoc(doc)
  if FORMAT ~= "latex" then
    return doc
  end
  local labels = {}
  doc = doc:walk({
    Div = function(div)
      if not div.classes:includes("numbered-equation") then
        return nil
      end
      local block = div.content[1]
      local formula = block and block.content and block.content[1]
      assert(#div.content == 1 and formula and #block.content == 1 and formula.t == "Math" and
        formula.mathtype == "DisplayMath", "Expected one display formula in " .. div.identifier)
      assert(div.identifier ~= "" and not labels[div.identifier], "Invalid equation label " .. div.identifier)
      labels[div.identifier] = true
      local math = formula.text:match("^%s*(.-)%s*$")
      return pandoc.RawBlock("latex", "\\begin{equation}\n\\label{" .. div.identifier .. "}\n" ..
        math .. "\n\\end{equation}")
    end,
  })
  return doc:walk({
    Image = function(image)
      local vector = image.attributes["vector"]
      if vector then
        image.src = vector
        image.attributes["vector"] = nil
        return image
      end
    end,
    Span = function(span)
      if not span.classes:includes("eq-ref") then
        return nil
      end
      local target = span.attributes["target"]
      assert(target and labels[target], "Missing equation target " .. tostring(target))
      return pandoc.RawInline("latex", "式~\\eqref{" .. target .. "}")
    end,
  })
end
