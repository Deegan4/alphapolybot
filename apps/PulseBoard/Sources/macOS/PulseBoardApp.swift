import SwiftUI

@main
struct PulseBoardApp: App {
    @State private var store = DashboardStore()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(store)
                .frame(minWidth: 1100, minHeight: 760)
                .preferredColorScheme(.dark)
                .task { store.start() }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1480, height: 980)
    }
}
