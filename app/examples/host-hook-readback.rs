//! 포털 경로를 실제로 돌려 보는 진단용 실행 파일. 세션 버스에 붙어
//! 파일 선택 → 문서 확인 → 읽기 → 판정까지 실행하고 결과만 출력한다.
fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    // 인자가 있으면 그 마운트의 문서를 바로 확인한다(마운트 검사만 건너뛴다).
    if arguments.len() == 2 {
        let verdict = outerlock::desktop::hosthook_portal::inspect_mount(&arguments[0], &arguments[1]);
        println!("inspect: {verdict:?}");
        return;
    }
    let verdict = outerlock::desktop::hosthook_portal::readback(&|id| {
        println!("document id: {id}");
    });
    println!("verdict: {verdict:?}");
}
