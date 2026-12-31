package app.nikkisync.mobile.ui;
import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.storage.OrganizerStore.Visibility;
import androidx.recyclerview.widget.*;
import java.util.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=35)
public class GalleryIncrementalTest {
    private AssetSummary photo(int id,long revision){
        return new AssetSummary("p"+id,"photo","ready","2026",id%2==0?"100":"200",revision,
            100,100,false,false,"t","p","v3.1","explicit").withSource("X:/a.jpg","X:/",1L);
    }
    @Test public void editsMovingBetweenFiltersMatchAFullRebuild(){
        var before=List.of(photo(2,2),photo(3,3),photo(4,4));
        var moved=new AssetSummary("p2","video","ready",null,"200",5,100,100,false,false,null,null,"3.2","explicit");
        var added=photo(6,6);
        // AssetSummary uses identity equality. An untouched row is reused by the real merge.
        var next=List.of(before.get(1),added,moved);
        var patch=new app.nikkisync.mobile.net.LibraryDelta.Patch(4,3,7,next,Set.of("p2","p4","p6"),
                Map.of("p2",moved,"p6",added),List.of(added),Set.of("p4"));
        for(int order:new int[]{0,1})for(int type:new int[]{0,1,2,3})for(String uid:new String[]{null,"100","200"})
            for(String version:new String[]{null,"3.1","3.2"}){
                var filter=new GalleryProjection.Filter(type,order,uid,null,version);
                assertEquals(GalleryProjection.build(next,filter),GalleryProjection.build(before,filter).apply(patch));
            }
    }
    @Test public void filtersRespectBothTieOrdersAndRecycledRevisions(){
        var a=photo(2,2);var b=photo(4,4);
        var rows=List.of(a,photo(3,3),b);
        for(int sort:new int[]{0,1}){
            var filter=new GalleryProjection.Filter(2,sort,"100","X:/","3.1");
            var model=GalleryProjection.build(rows,filter);
            assertEquals(sort==0?List.of(b,a):List.of(a,b),model.sorted());
            var hidden=new Visibility(Set.of(),Map.of("p4",4L),false,true);
            assertEquals(List.of(a),model.visible(hidden));
            assertEquals(model.sorted(),model.visible(new Visibility(Set.of(),Map.of("p4",3L),false,true)));
            assertEquals(List.of(b),model.visible(new Visibility(Set.of("p2"),Map.of(),true,true)));
        }
    }
    @Test public void refreshAnchorsFirstVisiblePhotoAndRetainsSurvivingSelection(){
        var context=RuntimeEnvironment.getApplication();
        var grid=new RecyclerView(context);
        var layout=new GridLayoutManager(context,3);
        grid.setLayoutManager(layout);
        var adapter=new GalleryAdapter(context,null,()->null,null);
        layout.setSpanSizeLookup(new GridLayoutManager.SpanSizeLookup(){
            public int getSpanSize(int i){return adapter.isHeader(i)?3:1;}
        });
        grid.setAdapter(adapter);
        List<AssetSummary> rows=new ArrayList<>();
        for(int i=0;i<120;i++)rows.add(photo(i,i));
        adapter.setItems(rows);
        measure(grid);
        layout.scrollToPositionWithOffset(40,-12);measure(grid);
        int pos=layout.findFirstVisibleItemPosition();
        assertTrue(pos>5);
        var anchor=adapter.visiblePhotos().get(pos-1);
        var viewport=adapter.onScreen(grid);
        assertEquals(anchor,viewport.get(0));
        assertFalse(viewport.contains(rows.get(0)));
        assertFalse(viewport.contains(rows.get(119)));
        int offset=layout.getDecoratedTop(layout.findViewByPosition(pos));
        adapter.toggle(anchor);adapter.toggle(rows.get(119));
        rows.remove(119);rows.add(0,photo(501,501));
        adapter.show(GalleryAdapter.prepare(rows,Set.of("p501")),grid);
        measure(grid);
        int moved=adapter.visiblePhotos().indexOf(anchor)+2;
        assertNotNull(layout.findViewByPosition(moved));
        assertEquals(offset,layout.getDecoratedTop(layout.findViewByPosition(moved)));
        assertTrue(adapter.onScreen(grid).contains(anchor));
        assertEquals(List.of(anchor),adapter.selectedItems());
    }
    private void measure(RecyclerView grid){
        grid.measure(0x40000000|600,0x40000000|900);grid.layout(0,0,600,900);
    }
}
