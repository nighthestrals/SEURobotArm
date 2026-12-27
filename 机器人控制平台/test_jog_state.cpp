// Exercise the actual controller with in-memory feedback. This translation unit
// deliberately excludes the EtherCAT backend and never launches a service.
#define PANEL_SIM_ONLY
#define main simulator_entry_for_test
#include "panel_engine.cpp"
#undef main

int main()
{
    try {
        Controller controller;
        PanelSample sample{};
        sample.actual = simulation_start();
        const Frame origin = sample.actual;
        auto tick = [&] {
            PanelCommand command{};
            controller.tick(sample,command);
            sample.enabled = command.enable;
            sample.actual = command.target;
        };
        auto expect = [](bool ok,const char* msg) {
            if (!ok) throw std::runtime_error(msg);
        };
        tick();
        controller.enable(true);
        tick();
        tick();
        std::uint64_t seq=0;
        auto step = [&] {
            Plan p;
            p.kind="JOINT";
            p.ticket=++seq;
            controller.reserve(p);
            // 0.437 counts. Two completed steps should move one count.
            p.path=p.jog.plan(p.start,p.kind,20,{{{0.0003,0,0,0,0,0}}},{});
            expect(controller.start(p),"plan failed");
        };
        auto finish = [&] {
            for (int i=0;i<100 && controller.snapshot().phase!=Phase::idle;++i) tick();
            expect(controller.snapshot().completed==seq,"completion lost");
        };
        step();
        tick(); // final frame, but not yet through a complete bus cycle
        expect(controller.snapshot().jog.axis==-1,"published an uncommitted reference");
        std::this_thread::sleep_for(sample_max_age+Milliseconds(5));
        tick();
        expect(controller.snapshot().interrupted_motion==seq,"missing feedback gap");
        step(); finish();
        expect(sample.actual==origin,"interrupted fraction leaked");
        step(); finish();
        expect(sample.actual[0]==origin[0]-1,"completed fraction not retained");
        const auto base=sample.actual;
        controller.stop_motion();
        step(); finish();
        controller.stop_motion();
        step(); finish();
        expect(sample.actual==base,"stop retained the fractional target");
        std::this_thread::sleep_for(sample_max_age+Milliseconds(5));
        tick();
        step(); finish();
        expect(sample.actual==base,"idle gap retained the fractional target");
        controller.enable(false); tick(); tick(); // acknowledge disabled feedback
        controller.enable(true); tick(); tick();
        step(); finish();
        expect(sample.actual==base,"disable retained the fractional target");

        // Cancel a MovePath while the planner is still working. A late result
        // cannot replace the last target, even after another ticket starts.
        Plan late;
        late.kind="MOVEPATH"; late.ticket=++seq;
        controller.reserve(late);
        controller.stop_motion();
        late.path.push_back(origin);
        expect(!controller.start(late),"cancelled plan accepted");
        tick();
        expect(sample.actual==base,"cancelled target sent");
        std::cout << "PASS: completed, interrupted, stopped, re-enabled and stale planning tickets\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
