import SwiftUI

struct WrapFlowLayout: Layout {
  var spacing: CGFloat = 8
  var lineSpacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let maxWidth = proposal.width ?? .infinity
    var x: CGFloat = 0
    var y: CGFloat = 0
    var lineHeight: CGFloat = 0
    var totalWidth: CGFloat = 0

    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0 && x + size.width > maxWidth {
        totalWidth = max(totalWidth, x - spacing)
        x = 0
        y += lineHeight + lineSpacing
        lineHeight = 0
      }
      x += size.width + spacing
      lineHeight = max(lineHeight, size.height)
    }
    if x > 0 {
      totalWidth = max(totalWidth, x - spacing)
    }
    let finalWidth = proposal.width ?? totalWidth
    return CGSize(width: finalWidth, height: y + lineHeight)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let maxWidth = bounds.width
    struct RowItem {
      let subview: LayoutSubview
      let size: CGSize
    }
    var rows: [[RowItem]] = [[]]
    var rowHeights: [CGFloat] = [0]
    var x: CGFloat = 0

    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0 && x + size.width > maxWidth {
        rows.append([])
        rowHeights.append(0)
        x = 0
      }
      let idx = rows.count - 1
      rows[idx].append(RowItem(subview: subview, size: size))
      rowHeights[idx] = max(rowHeights[idx], size.height)
      x += size.width + spacing
    }

    var y = bounds.minY
    for (rowIdx, row) in rows.enumerated() {
      let rowH = rowHeights[rowIdx]
      var curX = bounds.minX
      for item in row {
        let itemY = y + (rowH - item.size.height) * 0.5
        item.subview.place(
          at: CGPoint(x: curX, y: itemY),
          anchor: .topLeading,
          proposal: ProposedViewSize(item.size)
        )
        curX += item.size.width + spacing
      }
      y += rowH + lineSpacing
    }
  }
}
