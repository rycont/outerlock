// Curbox 공개 API 계약. 원본: curbox-app/curbox-android, CURBOX_API.md.
// 패키지 경로를 그대로 유지해야 스텁이 맞는다.
package neth.iecal.curbox.api;

interface ICurboxApi {
    int apiVersion();
    boolean isGranted();
    String execute(String command, in Bundle args);
    String query(String state);
    String list(String kind);
}
